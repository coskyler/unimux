package network

import (
	"context"
	"io"
	"net/http"
	"sync/atomic"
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
	var replies replyProgress
	peer, _, err := websocket.Dial(r.Context(), "ws://"+rt.addr.String()+"/rpc", &websocket.DialOptions{
		HTTPClient: client, OnPongReceived: replies.pong,
	})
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
	go forward(ctx, cancel, peer, local, &replies)
	go forward(ctx, cancel, local, peer, nil)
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
		if replies.probe(ctx, peer.Ping) != nil {
			return
		}
	}
}

// A pong shares the ordered stream with potentially large replies. Check
// progress on this stream only and keep just one outstanding ping.
type replyProgress struct{ received atomic.Uint64 }

// The daemon sends an unsolicited pong while reading a fragmented upload.
// Count it as progress while Ping still waits for its own matching response.
func (p *replyProgress) pong(context.Context, []byte) {
	p.received.Add(1)
}

func (p *replyProgress) Write(data []byte) (int, error) {
	p.received.Add(uint64(len(data)))
	return len(data), nil
}

func (p *replyProgress) probe(ctx context.Context, ping func(context.Context) error) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	last := p.received.Load()
	result := make(chan error, 1)
	go func() { result <- ping(ctx) }()
	check := time.NewTicker(5 * time.Second)
	defer check.Stop()
	for {
		select {
		case err := <-result:
			return err
		case <-ctx.Done():
			return ctx.Err()
		case <-check.C:
			now := p.received.Load()
			if now == last {
				return context.DeadlineExceeded
			}
			last = now
		}
	}
}

// Stream complete WebSocket messages with backpressure. Logical RPCs may
// span many messages and only the endpoints interpret their framing.
func forward(ctx context.Context, cancel context.CancelFunc, from, to *websocket.Conn, progress *replyProgress) {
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
		if progress != nil {
			src = io.TeeReader(src, progress)
		}
		if _, err := io.CopyBuffer(dst, src, buffer); err != nil || dst.Close() != nil {
			return
		}
	}
}
