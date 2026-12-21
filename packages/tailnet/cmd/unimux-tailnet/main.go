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
	"runtime"
	"sync"
	"time"

	"github.com/coskyler/unimux/packages/tailnet"
	"github.com/coskyler/unimux/packages/tailnet/internal/identity"
	"tailscale.com/tsnet"
	"tailscale.com/types/logger"
	"tailscale.com/util/dnsname"
)

type profile struct {
	dir, name, controlURL string
	port                  uint
	allowFile             bool
}

func (p *profile) parse(args []string) {
	flags := flag.NewFlagSet("unimux-tailnet", flag.ExitOnError)
	flags.StringVar(&p.dir, "dir", "", "Private Unimux profile directory")
	flags.StringVar(&p.name, "name", "", "Device name")
	flags.UintVar(&p.port, "port", 0, "Tailnet service port")
	flags.Parse(args)
	if !filepath.IsAbs(p.dir) || p.name == "" || p.port == 0 || p.port > 65535 {
		os.Exit(2)
	}
}

func main() {
	p := profile{allowFile: runtime.GOOS == "linux"}
	p.parse(os.Args[1:])
	p.run(os.Stdin, os.Stdout)
}

type command struct {
	ID      uint64           `json:"id"`
	Op      string           `json:"op"`
	Device  tailnet.Identity `json:"device"`
	Address netip.Addr       `json:"address"`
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

func (p profile) run(in io.Reader, out io.Writer) {
	enc := json.NewEncoder(out)
	var mu sync.Mutex
	send := func(m message) {
		mu.Lock()
		defer mu.Unlock()
		enc.Encode(m)
	}
	store, err := identity.Open(p.dir, p.allowFile)
	if err != nil {
		send(message{Event: "fatal", Error: "Cannot open the Tailscale identity. Check access to your credential store and profile directory."})
		return
	}
	node, err := tailnet.Start(&tsnet.Server{Dir: p.dir, Store: store, Hostname: dnsname.SanitizeHostname(p.name),
		ControlURL: p.controlURL, Logf: logger.Discard, UserLogf: logger.Discard}, uint16(p.port))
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
