package network

import (
	"context"
	"io"
	"net/http"
	"time"

	"github.com/coder/websocket"
)

// An advertisement proves a fresh connection can reach /host. Only a pong
// from the daemon on the existing socket can verify that stream after a handoff.
func (g *gateway) checkStreams() {
	g.mu.Lock()
	defer g.mu.Unlock()
	close(g.check)
	g.check = make(chan struct{})
}

func (g *gateway) nextCheck() <-chan struct{} {
	g.mu.RLock()
	defer g.mu.RUnlock()
	return g.check
}

func (g *gateway) serveRPC(w http.ResponseWriter, r *http.Request, rt *route) {
	client := &http.Client{
		Transport:     g.transport(rt.peer, rt.addr, rt.lifetime),
		Timeout:       8 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	peer, _, err := websocket.Dial(r.Context(), "ws://"+rt.addr.String()+"/rpc", &websocket.DialOptions{HTTPClient: client})
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	defer peer.CloseNow()
	check := g.nextCheck()
	// target already checked the exact WebKit origins, token and loopback authority.
	r.Header.Del("Origin")
	local, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer local.CloseNow()
	// The request context no longer owns the upgraded connections.
	ctx, cancel := context.WithCancel(rt.lifetime)
	defer cancel()
	go forward(ctx, cancel, peer, local)
	go forward(ctx, cancel, local, peer)
	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-check:
			check = g.nextCheck()
		case <-heartbeat.C:
		}
		probe, done := context.WithTimeout(ctx, 5*time.Second)
		err := peer.Ping(probe)
		done()
		if err != nil {
			return
		}
	}
}

// Stream complete WebSocket messages with backpressure. Logical RPCs may
// span many messages and only the endpoints interpret their framing.
func forward(ctx context.Context, cancel context.CancelFunc, from, to *websocket.Conn) {
	defer cancel()
	from.SetReadLimit(-1)
	buffer := make([]byte, 32<<10)
	for {
		kind, src, err := from.Reader(ctx)
		if err != nil {
			return
		}
		dst, err := to.Writer(ctx, kind)
		if err != nil {
			return
		}
		if _, err := io.CopyBuffer(dst, src, buffer); err != nil || dst.Close() != nil {
			return
		}
	}
}
