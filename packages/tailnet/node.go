// Package tailnet owns one embedded Tailscale identity and its verified streams.
// It has no dependency on the desktop process or Unimux's application protocol.
package tailnet

import (
	"context"
	"errors"
	"net"
	"regexp"
	"sync"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/tsnet"
)

type Node struct {
	server *tsnet.Server
	client *local.Client
	port   uint16
	// Serialize admission with permission changes. Network dialing and byte
	// transfer happen outside this lock.
	mu       sync.Mutex
	listener net.Listener
	owner    Identity
	streams  map[*Stream]struct{}
	closed   bool
}

func Start(server *tsnet.Server, port uint16) (*Node, error) {
	client, err := server.LocalClient()
	if err != nil {
		server.Close()
		return nil, err
	}
	return &Node{server: server, client: client, port: port, streams: make(map[*Stream]struct{})}, nil
}

func (n *Node) current(ctx context.Context) (Snapshot, error) {
	st, err := n.client.Status(ctx)
	if err != nil {
		return Snapshot{}, err
	}
	return snapshot(st), nil
}

// RecheckNetwork asks tsnet to re-evaluate interfaces and peer routes after a
// platform path change or wake. Keep access to tsnet's subsystems here.
func (n *Node) RecheckNetwork() {
	n.server.Sys().NetMon.Get().InjectEvent()
}

// Status also retires streams whose device was removed, retagged or replaced.
func (n *Node) Status(ctx context.Context) (Snapshot, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.closed {
		return Snapshot{}, net.ErrClosed
	}
	s, err := n.current(ctx)
	if s.Self == nil || s.Self.Identity != n.owner {
		n.unshare()
	}
	for stream := range n.streams {
		if n.verify(ctx, s, stream) == "" {
			n.drop(stream)
		}
	}
	return s, err
}

// Watch treats LocalAPI events only as invalidations. Status is authoritative.
// A dropped event stream must not disable change notifications for the node.
func (n *Node) Watch(ctx context.Context, changed func()) {
	for ctx.Err() == nil {
		n.watchOnce(ctx, changed)
		select {
		case <-ctx.Done():
			return
		case <-time.After(5 * time.Second):
		}
	}
}

func (n *Node) watchOnce(ctx context.Context, changed func()) {
	w, err := n.client.WatchIPNBus(ctx, ipn.NotifyInitialState|ipn.NotifyInitialStatus|ipn.NotifyPeerChanges)
	if err != nil {
		return
	}
	defer w.Close()
	for {
		event, err := w.Next()
		if err != nil {
			return
		}
		if event.State != nil || event.SelfChange != nil || event.BrowseToURL != nil || event.LoginFinished != nil || len(event.PeersRemoved)+len(event.PeersChanged) > 0 {
			changed()
		}
	}
}

var loginTarget = regexp.MustCompile(`^https://login\.tailscale\.com/a/[a-zA-Z0-9_-]+$`).MatchString

func (n *Node) Login(ctx context.Context) (string, error) {
	// A fresh node starts registration automatically. An expired or logged-out
	// node may need an explicit request. The URL stays out of status and logs.
	requested := false
	for {
		st, err := n.client.StatusWithoutPeers(ctx)
		if err != nil {
			return "", err
		}
		if st.BackendState == "Running" || st.BackendState == "NeedsMachineAuth" {
			return "", errors.New("login not required")
		}
		if st.AuthURL != "" {
			if n.server.ControlURL == "" && !loginTarget(st.AuthURL) {
				return "", errors.New("invalid Tailscale sign-in link")
			}
			return st.AuthURL, nil
		}
		if !requested && st.BackendState == "NeedsLogin" {
			if err := n.client.StartLoginInteractive(ctx); err != nil {
				return "", err
			}
			requested = true
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// Logout ends this node's lifetime. A later login must start with a fresh
// server, because logout also resets the backend's control settings.
func (n *Node) Logout(ctx context.Context) error {
	return n.shutdown(ctx, true)
}

func (n *Node) Close() error { return n.shutdown(context.Background(), false) }

func (n *Node) shutdown(ctx context.Context, logout bool) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.closed {
		return nil
	}
	n.closed = true
	n.unshare()
	for s := range n.streams {
		n.drop(s)
	}
	var err error
	if logout {
		err = n.client.Logout(ctx)
	}
	return errors.Join(err, n.server.Close())
}
