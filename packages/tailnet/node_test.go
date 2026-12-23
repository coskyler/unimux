package tailnet

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"testing"
	"testing/synctest"
	"time"

	"github.com/coskyler/unimux/packages/tailnet/internal/identity"
	"github.com/zalando/go-keyring"
	"tailscale.com/client/local"
	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
)

func TestFailedStartReleasesServer(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(dir, nil, 0600); err != nil {
		t.Fatal(err)
	}
	server := &tsnet.Server{Dir: dir, Logf: logger.Discard, UserLogf: logger.Discard}
	if _, err := Start(server, 46897); err == nil {
		t.Fatal("started with a file as the state directory")
	}
	if err := server.Close(); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("startup did not close the partial server: %v", err)
	}
}

func TestWatchRetriesAndHonorsCancellation(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		attempts := 0
		n := &Node{client: &local.Client{OmitAuth: true, Dial: func(context.Context, string, string) (net.Conn, error) {
			attempts++
			return nil, net.ErrClosed
		}}}
		go n.Watch(ctx, func() { t.Error("unexpected event") })
		time.Sleep(6 * time.Second)
		cancel()
		time.Sleep(10 * time.Second)
		synctest.Wait()
		if attempts != 2 {
			t.Fatalf("got %d attempts, want one retry and none after cancellation", attempts)
		}
	})
}

func coordinator(t *testing.T, same, login bool) *testcontrol.Server {
	t.Helper()
	for _, name := range []string{"TS_AUTHKEY", "TS_AUTH_KEY", "TSNET_FORCE_LOGIN", "TS_CLIENT_ID", "TS_CLIENT_SECRET", "TS_ID_TOKEN", "TS_AUDIENCE"} {
		t.Setenv(name, "")
	}
	keyring.MockInit()
	t.Cleanup(keyring.MockRestore)
	c := &testcontrol.Server{AllNodesSameUser: same, AllOnline: true, RequireAuth: login, DERPMap: integration.RunDERPAndSTUN(t, logger.Discard, "127.0.0.1"), MagicDNSDomain: "test.test", Logf: logger.Discard}
	c.HTTPTestServer = httptest.NewUnstartedServer(c)
	c.HTTPTestServer.Start()
	t.Cleanup(c.HTTPTestServer.Close)
	return c
}

func startTest(t *testing.T, c *testcontrol.Server, name, dir string) *Node {
	t.Helper()
	store, err := identity.Open(dir, false)
	if err != nil {
		t.Fatal(err)
	}
	n, err := Start(&tsnet.Server{Dir: dir, Store: store, Hostname: name, ControlURL: c.HTTPTestServer.URL, UserLogf: logger.Discard, Logf: logger.Discard}, 46897)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { n.Close() })
	return n
}

func waitState(t *testing.T, n *Node, ready func(Snapshot) bool) Snapshot {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 18*time.Second)
	defer cancel()
	for {
		s, err := n.Status(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if ready(s) {
			return s
		}
		select {
		case <-ctx.Done():
			t.Fatalf("state did not settle: %+v", s)
		case <-time.After(60 * time.Millisecond):
		}
	}
}

func TestEnrollment(t *testing.T) {
	c := coordinator(t, true, true)
	dir := t.TempDir()
	n := startTest(t, c, "work", dir)
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	url, err := n.Login(ctx)
	if err != nil || !c.CompleteAuth(url) {
		t.Fatal("missing structured login URL", err)
	}
	signedIn := func(s Snapshot) bool { return s.Self != nil }
	original := waitState(t, n, signedIn)
	if original.Account == "" {
		t.Fatal("expected account")
	}
	n.Close()
	n = startTest(t, c, "work", dir)
	if waitState(t, n, signedIn).Self.ID != original.Self.ID {
		t.Fatal("identity changed")
	}
	if err := n.Logout(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := n.Status(ctx); err == nil {
		t.Fatal("signed-out node still active")
	}
	n = startTest(t, c, "work", dir)
	waitState(t, n, func(s Snapshot) bool { return s.State == "signIn" && s.Self == nil })
	relogin, done := context.WithTimeout(ctx, 4*time.Second)
	defer done()
	url, err = n.Login(relogin)
	if err != nil || !c.CompleteAuth(url) {
		t.Fatal("cannot log in again", err)
	}
	waitState(t, n, signedIn)
}

func TestPrivateAddresses(t *testing.T) {
	peer := ipnstate.PeerStatus{ID: "node", UserID: 1, Online: true, HostName: "host", DNSName: "alias.test.", TailscaleIPs: []netip.Addr{
		netip.MustParseAddr("127.0.0.1"), netip.MustParseAddr("100.70.0.1"), netip.MustParseAddr("fd7a:115c:a1e0::1"), netip.MustParseAddr("192.168.0.1"), netip.MustParseAddr("::1")}}
	d := device(&peer)
	if d == nil || d.Name != "alias" || len(d.Addresses) != 2 || d.Addresses[0].String() != "100.70.0.1" {
		t.Fatal(d)
	}
	peer.Expired = true
	if device(&peer) != nil {
		t.Fatal("expired node accepted")
	}
	peer.Expired = false
	peer.AltSharerUserID = 2
	if device(&peer) != nil {
		t.Fatal("shared node accepted")
	}
}

func TestPeerWhoIs(t *testing.T) {
	expected := Identity{ID: "phone", UserID: "7"}
	for _, tc := range []struct {
		name string
		node tailcfg.Node
		user tailcfg.UserID
		want bool
	}{
		{"personal device", tailcfg.Node{StableID: "phone", User: 7}, 7, true},
		{"different device", tailcfg.Node{StableID: "other", User: 7}, 7, false},
		{"different owner", tailcfg.Node{StableID: "phone", User: 8}, 8, false},
		{"mismatched profile", tailcfg.Node{StableID: "phone", User: 7}, 8, false},
		{"expired", tailcfg.Node{StableID: "phone", User: 7, Expired: true}, 7, false},
		{"tagged", tailcfg.Node{StableID: "phone", User: 7, Tags: []string{"tag:work"}}, 7, false},
		{"shared", tailcfg.Node{StableID: "phone", User: 7, Sharer: 8}, 7, false},
	} {
		who := &apitype.WhoIsResponse{Node: &tc.node, UserProfile: &tailcfg.UserProfile{ID: tc.user}}
		if expected.matchesWhoIs(who) != tc.want {
			t.Errorf("%s: expected match=%v", tc.name, tc.want)
		}
	}
}

func TestPersonalStreams(t *testing.T) {
	c := coordinator(t, true, false)
	a := startTest(t, c, "laptop", t.TempDir())
	b := startTest(t, c, "server", t.TempDir())
	ready := func(s Snapshot) bool { return s.Self != nil && len(s.Peers) == 1 }
	x := waitState(t, a, ready)
	y := waitState(t, b, ready)
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	accepted := make(chan *Stream, 4)
	share := func() {
		if err := b.Share(ctx, y.Self.Identity, func(s *Stream) { accepted <- s }); err != nil {
			t.Fatal(err)
		}
	}
	reassigned := Identity{ID: y.Self.ID, UserID: "previous-user"}
	if err := b.Share(ctx, reassigned, func(s *Stream) { s.Close() }); err == nil {
		t.Fatal("transferred a grant to another user")
	}
	share()
	if _, err := a.Dial(ctx, reassigned, y.Self.Addresses[0]); err == nil {
		t.Fatal("reused a stale account route")
	}
	if _, err := a.Dial(ctx, y.Self.Identity, netip.MustParseAddr("127.0.0.1")); err == nil {
		t.Fatal("ordinary dial")
	}
	if _, err := a.Dial(ctx, Identity{ID: "stale", UserID: y.Self.UserID}, y.Self.Addresses[0]); err == nil {
		t.Fatal("wrong destination")
	}
	if len(y.Self.Addresses) != 2 {
		t.Fatal("need both IP families")
	}
	// Production maps omit MachineAuthorized on peers. Change only the
	// laptop's view of the server, leaving both local approvals intact.
	status, err := a.client.StatusWithoutPeers(ctx)
	if err != nil {
		t.Fatal(err)
	}
	addr := y.Self.Addresses[0].String()
	who, err := a.client.WhoIs(ctx, addr)
	if err != nil {
		t.Fatal(err)
	}
	who.Node.MachineAuthorized = false
	if !c.AddRawMapResponse(status.Self.PublicKey, &tailcfg.MapResponse{PeersChanged: []*tailcfg.Node{who.Node}}) {
		t.Fatal("could not update peer map")
	}
	waitState(t, a, func(s Snapshot) bool {
		peer, err := a.client.WhoIs(ctx, addr)
		return err == nil && !peer.Node.MachineAuthorized && len(s.Peers) == 1
	})
	open := func(ip netip.Addr) (*Stream, *Stream) {
		out, err := a.Dial(ctx, y.Self.Identity, ip)
		if err != nil {
			t.Fatal(err)
		}
		out.SetDeadline(time.Now().Add(10 * time.Second))
		if _, err = out.Write([]byte("ok")); err != nil {
			t.Fatal(err)
		}
		select {
		case in := <-accepted:
			in.SetDeadline(time.Now().Add(5 * time.Second))
			buf := make([]byte, 2)
			if _, err := io.ReadFull(in, buf); err != nil || string(buf) != "ok" || in.PeerID != x.Self.ID || in.LocalAddr().(*net.TCPAddr).AddrPort().Addr() != ip {
				t.Fatal("incorrect stream", err)
			}
			return out, in
		case <-ctx.Done():
			t.Fatal("accept timed out")
			return nil, nil
		}
	}
	closed := func(conn net.Conn) {
		conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		if _, err := conn.Read(make([]byte, 1)); err == nil || isTimeout(err) {
			t.Fatal("still connected", err)
		}
		conn.Close()
	}
	for _, ip := range y.Self.Addresses {
		out, in := open(ip)
		b.Unshare()
		closed(out)
		closed(in)
		share()
	}
	out, in := open(y.Self.Addresses[0])
	for _, peer := range c.AllNodes() {
		if string(peer.StableID) == x.Self.ID {
			peer.Tags = []string{"tag:other"}
			c.UpdateNode(peer)
		}
	}
	waitState(t, b, func(s Snapshot) bool { return len(s.Peers) == 0 })
	closed(out)
	closed(in)
}
func isTimeout(e error) bool { v, ok := e.(net.Error); return ok && v.Timeout() }

func TestDifferentUsers(t *testing.T) {
	c := coordinator(t, false, false)
	a := startTest(t, c, "first", t.TempDir())
	b := startTest(t, c, "other", t.TempDir())
	ready := func(s Snapshot) bool { return s.Self != nil }
	x := waitState(t, a, ready)
	y := waitState(t, b, ready)
	// Personal discovery intentionally hides the other account. Before
	// simulating a foreign client, wait for the underlying maps on both nodes.
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	sees := func(n *Node, id string) bool {
		status, err := n.client.Status(ctx)
		if err != nil {
			t.Fatal(err)
		}
		for _, p := range status.Peer {
			if string(p.ID) == id && p.Online {
				return true
			}
		}
		return false
	}
	for !sees(a, y.Self.ID) || !sees(b, x.Self.ID) {
		select {
		case <-ctx.Done():
			t.Fatal("both devices did not reach the control server")
		case <-time.After(50 * time.Millisecond):
		}
	}
	if len(waitState(t, a, ready).Peers) > 0 || len(waitState(t, b, ready).Peers) > 0 {
		t.Fatal("leaked another user")
	}
	if _, err := a.Dial(ctx, y.Self.Identity, y.Self.Addresses[0]); err == nil {
		t.Fatal("accepted another owner")
	}
	seen := make(chan struct{}, 1)
	if err := b.Share(ctx, y.Self.Identity, func(s *Stream) { seen <- struct{}{}; s.Close() }); err != nil {
		t.Fatal(err)
	}
	// A client outside Unimux can still send packets to the advertised port.
	target := netip.AddrPortFrom(y.Self.Addresses[0], b.port)
	conn, err := a.server.Dial(ctx, "tcp", target.String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(3 * time.Second))
	conn.Write([]byte("hello"))
	if _, err := conn.Read(make([]byte, 1)); err == nil || isTimeout(err) {
		t.Fatal("did not reject other user's connection", err)
	}
	select {
	case <-seen:
		t.Fatal("other user reached application")
	default:
	}
}

func TestDeviceNamesAndApproval(t *testing.T) {
	st := &ipnstate.Status{BackendState: "NeedsMachineAuth", Self: &ipnstate.PeerStatus{ID: "1", HostName: "device", UserID: 1, Online: true, TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.80.0.1")}}, Peer: map[key.NodePublic]*ipnstate.PeerStatus{
		{}: {ID: "2", HostName: "Device", UserID: 1, Online: true, TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.80.0.2")}},
	}}
	if s := snapshot(st); s.Self != nil || s.State != "approval" || len(s.Peers) > 0 {
		t.Fatal("unapproved")
	}
	st.BackendState = "Running"
	s := snapshot(st)
	if len(s.Peers) != 1 || s.Peers[0].Name != "Device (100.80.0.2)" {
		t.Fatal(s)
	}
	st.Self.UserID = 0
	if denied := snapshot(st); denied.State != "restricted" || denied.Self != nil || len(denied.Peers) > 0 {
		t.Fatal("unowned device was not isolated")
	}
}

func TestLoginTarget(t *testing.T) {
	for u, valid := range map[string]bool{
		"https://login.tailscale.com/a/abc123":       true,
		"https://login.tailscale.com/a/":             false,
		"http://login.tailscale.com/a/test":          false,
		"https://login.tailscale.com.invalid/a/test": false,
		"https://other@login.tailscale.com/a/test":   false,
		"https://login.tailscale.com:9999/a/test":    false,
		"https://login.tailscale.com/a/../other":     false,
		"https://login.tailscale.com/admin":          false,
		"file:///tmp/private":                        false,
	} {
		if loginTarget(u) != valid {
			t.Errorf("unexpected login URL verdict for test case %q", u)
		}
	}
}
