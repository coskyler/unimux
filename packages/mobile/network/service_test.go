package network

import (
	"context"
	"encoding/json"
	"net"
	"net/netip"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coskyler/unimux/packages/tailnet"
)

func TestMobileBuilds(t *testing.T) {
	for _, tc := range []struct {
		config, id, name, hostname string
		port                       uint16
	}{
		{"tauri.conf.json", "app.unimux.mobile.dev", "Unimux Dev", "unimux-mobile-dev", 46898},
		{"tauri.official.conf.json", "app.unimux.mobile", "Unimux", "unimux-mobile", 46897},
	} {
		t.Run(tc.name, func(t *testing.T) {
			data, err := os.ReadFile("../src-tauri/" + tc.config)
			if err != nil {
				t.Fatal(err)
			}
			var config struct{ Identifier, ProductName string }
			if err := json.Unmarshal(data, &config); err != nil {
				t.Fatal(err)
			}
			if config.Identifier != tc.id || config.ProductName != tc.name {
				t.Fatalf("unexpected app identity: %+v", config)
			}
			name, port, err := networkFor(config.Identifier)
			if err != nil || name != tc.hostname || port != tc.port {
				t.Fatalf("got %q, %d, %v", name, port, err)
			}
		})
	}
}

func TestUnknownBuildCannotOpenIdentity(t *testing.T) {
	for _, id := range []string{"", "app.unimux.mobile.preview", "app.unimux.mobile.dev.other"} {
		_, err := Start(t.TempDir(), id, version, func(bool) ([]byte, error) {
			t.Fatal("accessed the Keychain for an unknown build")
			return nil, nil
		})
		if err == nil {
			t.Fatalf("accepted unknown build %q", id)
		}
	}
}

type stubNode struct {
	events   chan tailnet.Snapshot
	next     chan struct{}
	stopped  bool
	logout   bool
	rechecks atomic.Int32
}

func (n *stubNode) RecheckNetwork() { n.rechecks.Add(1) }

func TestNetworkRecoveryDoesNotWaitForThePeriodicScan(t *testing.T) {
	n := &stubNode{events: make(chan tailnet.Snapshot, 4), next: make(chan struct{}, 1)}
	s := snapshot()
	s.Peers = nil
	n.events <- s
	svc, err := start(n, version, 46897)
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Stop(false)
	wait := func(state string) View {
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			if v := svc.Status(); v.State == state {
				return v
			}
			time.Sleep(5 * time.Millisecond)
		}
		t.Fatalf("did not return to %s", state)
		return View{}
	}
	before := wait("connected")
	n.events <- tailnet.Snapshot{State: "connecting"}
	n.next <- struct{}{}
	if v := wait("connecting"); v.Token != "" || v.Owner != "" {
		t.Fatal("cached authority after losing the live directory")
	}
	n.events <- s
	after := wait("connected")
	if after.Token == before.Token || after.Owner != before.Owner {
		t.Fatal("expected a fresh gateway token with the same verified owner")
	}
	if n.rechecks.Load() != 0 {
		t.Fatal("ordinary directory changes should not trigger network events")
	}
	svc.Refresh()
	if n.rechecks.Load() != 1 {
		t.Fatal("explicit refresh did not wake the embedded node")
	}
	// Discovery has already backed off. The first sample on a new path
	// can still be disconnected while the interface acquires an address.
	n.events <- tailnet.Snapshot{State: "connecting"}
	wait("connecting")
	n.events <- s
	wait("connected")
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
