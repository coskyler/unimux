// Command unimux-tailnet serves one daemon on its inherited pipes. The TS
// profile and all network policy live behind this process boundary.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/coskyler/unimux/packages/tailnet"
	"github.com/coskyler/unimux/packages/tailnet/internal/identity"
	"tailscale.com/tsnet"
	"tailscale.com/types/logger"
	"tailscale.com/util/dnsname"
)

func main() {
	dir := flag.String("dir", "", "Private Unimux profile directory")
	name := flag.String("name", "", "Device name")
	port := flag.Uint("port", 0, "Tailnet service port")
	flag.Parse()
	if !filepath.IsAbs(*dir) || *name == "" || *port == 0 || *port > 65535 {
		os.Exit(2)
	}
	run(*dir, *name, uint16(*port), "", os.Stdin, os.Stdout)
}

type command struct {
	ID      uint64     `json:"id"`
	Op      string     `json:"op"`
	Device  string     `json:"device"`
	Address netip.Addr `json:"address"`
}

type message struct {
	ID     uint64 `json:"id,omitempty"`
	Result any    `json:"result,omitempty"`
	Error  string `json:"error,omitempty"`
	Event  string `json:"event,omitempty"`
}

type incoming struct {
	ticket
	Peer    string `json:"peer"`
	Address string `json:"address"`
}

func run(dir, name string, port uint16, controlURL string, in io.Reader, out io.Writer) {
	enc := json.NewEncoder(out)
	var mu sync.Mutex
	send := func(m message) {
		mu.Lock()
		defer mu.Unlock()
		enc.Encode(m)
	}
	store, err := identity.Open(dir)
	if err != nil {
		send(message{Event: "fatal", Error: "Cannot open the Tailscale identity. Check access to your credential store and profile directory."})
		return
	}
	node, err := tailnet.Start(&tsnet.Server{Dir: dir, Store: store, Hostname: dnsname.SanitizeHostname(name), ControlURL: controlURL, Logf: logger.Discard, UserLogf: logger.Discard}, port)
	if err != nil {
		send(message{Event: "fatal", Error: "Cannot start embedded Tailscale."})
		return
	}
	defer node.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go node.Watch(ctx, func() { send(message{Event: "changed"}) })
	dec := json.NewDecoder(in)
	for {
		var cmd command
		if dec.Decode(&cmd) != nil {
			return
		}
		// Never expose raw backend errors, which may contain a login URL.
		reply := func(result any, err error, failure string) {
			if err != nil {
				send(message{ID: cmd.ID, Error: failure})
			} else {
				send(message{ID: cmd.ID, Result: result})
			}
		}
		switch cmd.Op {
		case "status":
			timeout, stop := context.WithTimeout(ctx, 5*time.Second)
			state, err := node.Status(timeout)
			stop()
			reply(state, err, "Cannot read Tailscale status. Use a personal, untagged device.")
		case "login":
			go func() {
				timeout, stop := context.WithTimeout(ctx, 10*time.Second)
				defer stop()
				url, err := node.Login(timeout)
				reply(url, err, "Cannot start Tailscale sign-in. Check your connection and try again.")
			}()
		case "logout":
			cancel()
			timeout, stop := context.WithTimeout(context.Background(), 8*time.Second)
			err := node.Logout(timeout)
			stop()
			if clear := store.Forget(); clear != nil {
				reply(nil, clear, "Could not remove the local Tailscale credentials.")
			} else {
				reply(nil, err, "Signed out locally. Remove this device in Tailscale to finish revoking access.")
			}
			return
		case "share":
			timeout, stop := context.WithTimeout(ctx, 5*time.Second)
			err := node.Share(timeout, cmd.Device, func(s *tailnet.Stream) {
				t, err := offer(s)
				if err == nil {
					send(message{Event: "incoming", ID: cmd.ID, Result: incoming{t, s.PeerID, s.LocalAddr().(*net.TCPAddr).IP.String()}})
				}
			})
			stop()
			reply(nil, err, "Cannot listen on this tailnet.")
		case "unshare":
			node.Unshare()
			reply(nil, nil, "")
		case "dial":
			go func() {
				timeout, stop := context.WithTimeout(ctx, 5*time.Second)
				defer stop()
				s, err := node.Dial(timeout, cmd.Device, cmd.Address)
				if err != nil {
					reply(nil, err, "Tailscale peer unavailable.")
					return
				}
				t, err := offer(s)
				reply(t, err, "Cannot open a local stream.")
			}()
		default:
			send(message{ID: cmd.ID, Error: "Unknown helper operation."})
		}
	}
}
