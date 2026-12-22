package network

import (
	"context"
	"net"
	"net/netip"
	"testing"
	"time"

	"github.com/coskyler/unimux/packages/tailnet"
)

type stubNode struct {
	events  chan tailnet.Snapshot
	next    chan struct{}
	stopped bool
	logout  bool
}

func (n *stubNode) Watch(ctx context.Context, changed func()) error {
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-n.next:
			changed()
		}
	}
}

func (n *stubNode) Status(ctx context.Context) (tailnet.Snapshot, error) {
	select {
	case s := <-n.events:
		return s, nil
	case <-ctx.Done():
		return tailnet.Snapshot{}, ctx.Err()
	}
}

func (n *stubNode) Dial(context.Context, tailnet.Identity, netip.Addr) (*tailnet.Stream, error) {
	return nil, net.ErrClosed
}

func (n *stubNode) Login(context.Context) (string, error) {
	return "https://login.tailscale.com/a/test", nil
}

func (n *stubNode) Close() error { n.stopped = true; return nil }

func (n *stubNode) Logout(context.Context) error { n.logout = true; return n.Close() }

func TestServiceLifecycle(t *testing.T) {
	for _, logout := range []bool{false, true} {
		n := &stubNode{events: make(chan tailnet.Snapshot, 4), next: make(chan struct{}, 4)}
		svc, err := start(n, version, 46897)
		if err != nil {
			t.Fatal(err)
		}
		wait := func(s tailnet.Snapshot) View {
			n.events <- s
			deadline := time.Now().Add(2 * time.Second)
			for time.Now().Before(deadline) {
				if v := svc.Status(); v.State == s.State {
					return v
				}
				time.Sleep(5 * time.Millisecond)
			}
			t.Fatal(s.State)
			return View{}
		}
		wait(tailnet.Snapshot{State: "signIn"})
		if link, err := svc.Login(); err != nil || link == "" {
			t.Fatal("missing login URL")
		}
		n.next <- struct{}{}
		wait(tailnet.Snapshot{State: "approval"})
		svc.Refresh()
		s := snapshot()
		s.Peers = nil
		if v := wait(s); v.Token == "" || len(v.Peers) != 0 || v.Owner == "" {
			t.Fatal("missing owner")
		}
		svc.Refresh()
		if err := svc.Stop(logout); err != nil || !n.stopped || n.logout != logout {
			t.Fatal("stop failed", err)
		}
	}
}
