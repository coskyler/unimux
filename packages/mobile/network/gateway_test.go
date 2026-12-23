package network

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/coder/websocket"
	"github.com/coskyler/unimux/packages/tailnet"
)

const host = "21010d17-868f-4738-b5ef-f6a5bae53b7a"
const version = 42

var ip = netip.MustParseAddr("100.64.0.2")
var peer = tailnet.Device{Identity: tailnet.Identity{ID: "studio", UserID: "1"}, Name: "Studio", Online: true, Addresses: []netip.Addr{ip}}

func snapshot() tailnet.Snapshot {
	return tailnet.Snapshot{State: "connected", Account: "a", Self: &tailnet.Device{Identity: tailnet.Identity{ID: "phone", UserID: "1"}, Addresses: []netip.Addr{netip.MustParseAddr("100.64.0.1")}}, Peers: []tailnet.Device{peer}}
}

func gatewayFor(t *testing.T, v int) (*gateway, *atomic.Int64) {
	return gatewayWithOptions(t, v, nil)
}

func gatewayWithOptions(t *testing.T, v int, opts *websocket.AcceptOptions) (*gateway, *atomic.Int64) {
	var calls atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Host != "100.64.0.2:46897" || r.Header.Get("Origin") != "" || r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" || r.Header.Get("X-Forwarded-For") != "" {
			t.Errorf("leaked headers to peer %s %s %v", r.Host, r.URL, r.Header)
		}
		switch r.URL.Path {
		case "/host":
			json.NewEncoder(w).Encode(map[string]any{"id": host, "version": v, "homeDirectory": "/home"})
		case "/rpc":
			ws, err := websocket.Accept(w, r, opts)
			if err != nil {
				t.Error(err)
				return
			}
			defer ws.CloseNow()
			ws.SetReadLimit(512 << 10)
			for {
				typ, data, err := ws.Read(r.Context())
				if err != nil {
					return
				}
				if ws.Write(r.Context(), typ, data) != nil {
					return
				}
			}
		default:
			if r.Header.Get("Range") != "bytes=0-4" {
				t.Error("missing byte range")
			}
			w.Header().Set("Content-Range", "bytes 0-4/10")
			w.Header().Set("Set-Cookie", "should-not-leak")
			w.WriteHeader(206)
			fmt.Fprint(w, "bytes")
		}
	}))
	t.Cleanup(server.Close)
	g, err := listen(context.Background(), version, 46897, func(ctx context.Context, p tailnet.Identity, addr netip.Addr) (net.Conn, error) {
		if p.UserID != peer.UserID || addr != ip {
			return nil, fmt.Errorf("unverified peer")
		}
		return (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(g.close)
	return g, &calls
}

func TestDelayedPongBehindIncomingData(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var replies replyProgress
		start := time.Now()
		err := replies.probe(t.Context(), func(ctx context.Context) error {
			for range 5 {
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(3 * time.Second):
					replies.Write([]byte("more data"))
				}
			}
			return nil
		})
		if err != nil || time.Since(start) != 15*time.Second {
			t.Fatal("a progressing transfer must not expire", err)
		}
		start = time.Now()
		err = replies.probe(t.Context(), func(ctx context.Context) error {
			<-ctx.Done()
			return ctx.Err()
		})
		if err == nil || time.Since(start) != 5*time.Second {
			t.Fatal("silence must expire the next probe")
		}
	})
}

func TestUploadProgressKeepsAnOutstandingProbeAlive(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var replies replyProgress
		err := replies.probe(t.Context(), func(ctx context.Context) error {
			for range 4 {
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(3 * time.Second):
					replies.pong(ctx, nil)
				}
			}
			return nil
		})
		if err != nil {
			t.Fatal("the daemon was still receiving the upload", err)
		}
	})
}

func TestHandoffChecksTheLiveStreamEvenWhenDiscoveryWorks(t *testing.T) {
	var stalled atomic.Bool
	checked := make(chan struct{}, 2)
	g, _ := gatewayWithOptions(t, version, &websocket.AcceptOptions{
		OnPingReceived: func(context.Context, []byte) bool {
			select {
			case checked <- struct{}{}:
			default:
			}
			return !stalled.Load()
		},
	})
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	view := g.update(ctx, snapshot())
	dial := func() *websocket.Conn {
		url := fmt.Sprintf("ws://127.0.0.1:%d/rpc/%s/%s", view.Port, view.Token, host)
		c, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {"tauri://localhost"}}})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.CloseNow() })
		c.SetReadLimit(512 << 10)
		return c
	}
	echo := func(c *websocket.Conn) {
		body := strings.Repeat("x", 512<<10)
		if err := c.Write(ctx, websocket.MessageText, []byte(body)); err != nil {
			t.Fatal(err)
		}
		if typ, data, err := c.Read(ctx); err != nil || typ != websocket.MessageText || string(data) != body {
			t.Fatalf("damaged frame (%d bytes): %v", len(data), err)
		}
	}
	c := dial()
	echo(c)
	service := &Service{node: &stubNode{}, gateway: g, changed: make(chan struct{}, 1)}
	check := func() {
		service.Refresh()
		select {
		case <-checked:
		case <-time.After(time.Second):
			t.Fatal("no health check on the open socket")
		}
	}
	check()
	echo(c)
	stalled.Store(true)
	check()
	if !g.update(ctx, snapshot()).Peers[0].Online {
		t.Fatal("the host should still answer discovery probes")
	}
	if _, _, err := c.Read(ctx); err == nil || ctx.Err() != nil {
		t.Fatal("silent socket never closed", err)
	}
	stalled.Store(false)
	echo(dial())
}

func TestBoundGateway(t *testing.T) {
	g, calls := gatewayFor(t, version)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	view := g.update(ctx, snapshot())
	if len(view.Peers) != 1 || view.Peers[0].ID != host || view.Peers[0].Name != "Studio" || !view.Peers[0].Online {
		t.Fatal(view)
	}
	path := "/hosts/" + host + "/media/abc." + strings.Repeat("a", 64) + "?download"
	base := fmt.Sprintf("http://127.0.0.1:%d", view.Port)
	for _, suffix := range []string{"/rpc", "/host", path + "&bad", "/hosts/" + host + "/source/abc", "/rpc/guess/" + host} {
		resp, err := http.Get(base + suffix)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != 404 {
			t.Fatal(resp.StatusCode)
		}
	}
	if calls.Load() != 1 {
		t.Fatal("unexpected upstream access")
	}
	req, _ := http.NewRequest("GET", base+path, nil)
	req.Header.Set("Range", "bytes=0-4")
	req.Header.Set("Authorization", "secret")
	req.Header.Set("Cookie", "secret")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(data) != "bytes" || resp.StatusCode != 206 || resp.Header.Get("Content-Range") != "bytes 0-4/10" || resp.Header.Get("Set-Cookie") != "" || !strings.HasPrefix(resp.Header.Get("Content-Security-Policy"), "sandbox") {
		t.Fatal(resp, data)
	}
	rpc := "ws" + strings.TrimPrefix(base, "http") + "/rpc/" + view.Token + "/" + host
	options := &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {"tauri://localhost"}, "Cookie": {"secret"}}}
	untrusted := *options
	untrusted.HTTPHeader = http.Header{"Origin": {"https://example.org"}}
	if c, _, err := websocket.Dial(ctx, rpc, &untrusted); err == nil {
		c.CloseNow()
		t.Fatal("web origin accepted")
	}
	c, _, err := websocket.Dial(ctx, rpc, options)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	if err = c.Write(ctx, websocket.MessageText, []byte("hello")); err != nil {
		t.Fatal(err)
	}
	if _, b, err := c.Read(ctx); err != nil || string(b) != "hello" {
		t.Fatal(err)
	}
	s := snapshot()
	s.Peers[0].Online = false
	next := g.update(ctx, s)
	if len(next.Peers) != 1 || next.Peers[0].Online {
		t.Fatal(next)
	}
	if _, _, err = c.Read(ctx); err == nil || ctx.Err() != nil {
		t.Fatal("live route survived disconnect", err)
	}
	if _, _, err = websocket.Dial(ctx, rpc, nil); err == nil {
		t.Fatal("offline route retained")
	}
}

func TestDirectory(t *testing.T) {
	g, calls := gatewayFor(t, version+1)
	view := g.update(t.Context(), snapshot())
	if len(view.Peers) != 1 || view.Peers[0].Version == version {
		t.Fatal(view)
	}
	base := url.URL{Scheme: "ws", Host: fmt.Sprint("127.0.0.1:", view.Port), Path: "/rpc/" + view.Token + "/" + host}
	if c, _, err := websocket.Dial(t.Context(), base.String(), &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {"tauri://localhost"}}}); err == nil {
		c.CloseNow()
		t.Fatal("mismatch accepted")
	}
	if calls.Load() != 1 {
		t.Fatal("wrong version dialed")
	}
	dup := snapshot()
	other := peer
	other.ID = "duplicate"
	dup.Peers = append(dup.Peers, other)
	if v := g.update(t.Context(), dup); len(v.Peers) != 0 || v.Issue == "" {
		t.Fatal("ambiguous identity accepted")
	}
	g.update(t.Context(), snapshot())
	if v := g.update(t.Context(), tailnet.Snapshot{State: "signIn"}); len(v.Peers) != 0 || v.Token != "" {
		t.Fatal("retained previous identity")
	}
}

func TestRefreshKeepsTheWorkingAddressWhileAdvertised(t *testing.T) {
	g, _ := gatewayFor(t, version)
	g.update(t.Context(), snapshot())
	probe := g.dial
	var attempts atomic.Int32
	g.dial = func(ctx context.Context, id tailnet.Identity, addr netip.Addr) (net.Conn, error) {
		attempts.Add(1)
		return probe(ctx, id, addr)
	}
	snap := snapshot()
	snap.Peers[0].Addresses = []netip.Addr{netip.MustParseAddr("100.64.0.99"), ip}
	if v := g.update(t.Context(), snap); len(v.Peers) != 1 || !v.Peers[0].Online || attempts.Load() != 1 {
		t.Error("tried an alternate address before the active route")
	}
	snap.Peers[0].Addresses = snap.Peers[0].Addresses[:1]
	if v := g.update(t.Context(), snap); len(v.Peers) != 1 || v.Peers[0].Online {
		t.Error("retained a withdrawn address")
	}
}
