package network

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/coskyler/unimux/packages/tailnet"
)

type gateway struct {
	ctx        context.Context
	server     *http.Server
	authority  string
	port       int
	remotePort uint16
	version    int
	dial       dialPeer

	mu     sync.RWMutex
	owner  tailnet.Identity
	token  string
	routes map[string]*route
}

func listen(ctx context.Context, version int, remotePort uint16, dial dialPeer) (*gateway, error) {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	g := &gateway{ctx: ctx, port: l.Addr().(*net.TCPAddr).Port, authority: l.Addr().String(), remotePort: remotePort, version: version, dial: dial}
	g.server = &http.Server{Handler: g, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second}
	go g.server.Serve(l)
	return g, nil
}

func (g *gateway) retireAll() {
	for _, r := range g.routes {
		if r.retire != nil {
			r.retire()
		}
	}
	g.routes = nil
}

func (g *gateway) close() {
	g.mu.Lock()
	g.retireAll()
	g.mu.Unlock()
	g.server.Close()
}

// Dial only through the verified node, including after an interface change.
// net/http can detach a dial from its request, so also bind it to route lifetime.
func (g *gateway) transport(id tailnet.Identity, addr netip.AddrPort, lifetime context.Context) *http.Transport {
	return &http.Transport{DisableKeepAlives: true, DisableCompression: true, ResponseHeaderTimeout: 10 * time.Second,
		DialContext: func(parent context.Context, _, target string) (net.Conn, error) {
			if target != addr.String() {
				return nil, errors.New("wrong endpoint")
			}
			ctx, cancel := context.WithTimeout(parent, 6*time.Second)
			defer cancel()
			stop := context.AfterFunc(lifetime, cancel)
			defer stop()
			c, err := g.dial(ctx, id, addr.Addr())
			if err != nil {
				return nil, err
			}
			if lifetime.Err() != nil {
				c.Close()
				return nil, net.ErrClosed
			}
			return c, nil
		}}
}

var mediaPath = regexp.MustCompile(`^/hosts/([a-f0-9-]{36})(/media/[A-Za-z0-9_-]+\.[a-f0-9]{64}(?:\?download)?|/html-preview)$`)

func (g *gateway) target(r *http.Request) (*route, string) {
	if r.Host != g.authority || r.ContentLength != 0 || r.URL.IsAbs() || (r.Method != "GET" && r.Method != "HEAD") {
		return nil, ""
	}
	g.mu.RLock()
	defer g.mu.RUnlock()
	if strings.HasPrefix(r.RequestURI, "/rpc/") {
		origin := r.Header.Get("Origin")
		if origin != "tauri://localhost" && origin != "http://127.0.0.1:1421" && origin != "null" {
			return nil, ""
		}
		id, ok := strings.CutPrefix(r.RequestURI, "/rpc/"+g.token+"/")
		if ok && g.token != "" && r.Method == "GET" && strings.EqualFold(r.Header.Get("Upgrade"), "websocket") && r.Header.Get("Sec-WebSocket-Key") != "" {
			return g.routes[id], "/rpc"
		}
	} else if match := mediaPath.FindStringSubmatch(r.RequestURI); match != nil && r.Header.Get("Upgrade") == "" {
		return g.routes[match[1]], match[2]
	}
	return nil, ""
}

func (g *gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	rt, path := g.target(r)
	if rt == nil || rt.lifetime == nil || rt.lifetime.Err() != nil {
		http.NotFound(w, r)
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(rt.lifetime, cancel)
	defer stop()
	proxy := httputil.ReverseProxy{
		Transport: g.transport(rt.peer, rt.addr, rt.lifetime),
		Rewrite: func(p *httputil.ProxyRequest) {
			out := p.Out
			out.Host = rt.addr.String()
			out.URL.Host = out.Host
			out.URL.Scheme = "http"
			out.URL.Path, out.URL.RawQuery, _ = strings.Cut(path, "?")
			out.URL.RawPath = ""
			out.Header = make(http.Header)
			if path == "/rpc" {
				out.Header.Set("Connection", "Upgrade")
				out.Header.Set("Upgrade", "websocket")
				out.Header.Set("Sec-WebSocket-Key", r.Header.Get("Sec-WebSocket-Key"))
				out.Header.Set("Sec-WebSocket-Version", "13")
			} else if v := r.Header.Get("Range"); v != "" {
				out.Header.Set("Range", v)
			}
		},
		ModifyResponse: func(res *http.Response) error {
			h := res.Header
			res.Header = make(http.Header)
			if path == "/rpc" {
				if res.StatusCode != http.StatusSwitchingProtocols {
					return errors.New("upgrade failed")
				}
				for _, key := range []string{"Connection", "Upgrade", "Sec-WebSocket-Accept"} {
					res.Header.Set(key, h.Get(key))
				}
				return nil
			}
			if res.StatusCode == http.StatusSwitchingProtocols {
				return errors.New("unexpected upgrade")
			}
			for _, key := range []string{"Content-Type", "Content-Length", "Content-Disposition", "Content-Range", "Accept-Ranges", "Cache-Control", "Access-Control-Allow-Origin"} {
				if v := h.Get(key); v != "" {
					res.Header.Set(key, v)
				}
			}
			res.Header.Set("X-Content-Type-Options", "nosniff")
			res.Header.Set("Referrer-Policy", "no-referrer")
			policy := "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'"
			if path == "/html-preview" && strings.HasPrefix(h.Get("Content-Security-Policy"), "sandbox allow-scripts allow-forms;") {
				policy = h.Get("Content-Security-Policy")
			}
			res.Header.Set("Content-Security-Policy", policy)
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) { w.WriteHeader(http.StatusBadGateway) },
	}
	proxy.ServeHTTP(w, r.WithContext(ctx))
}
