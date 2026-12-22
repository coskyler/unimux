// Package network connects the mobile webview to verified Unimux hosts.
// It has no daemon credentials and never accepts incoming tailnet connections.
package network

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"sort"
	"sync"
	"time"

	"github.com/coskyler/unimux/packages/tailnet"
	"github.com/google/uuid"
)

type identity struct {
	ID      string `json:"id"`
	Version int    `json:"version"`
	Home    string `json:"homeDirectory"`
}

type hostInfo struct {
	identity
	Name   string `json:"name"`
	Online bool   `json:"online"`
}

// View is private to the trusted webview. Never log or persist the loopback token.
type View struct {
	State   string     `json:"state"`
	Account string     `json:"account,omitempty"`
	Owner   string     `json:"owner,omitempty"`
	Issue   string     `json:"issue,omitempty"`
	Peers   []hostInfo `json:"peers"`
	Port    int        `json:"port,omitempty"`
	Token   string     `json:"token,omitempty"`
}

type dialPeer func(context.Context, tailnet.Identity, netip.Addr) (net.Conn, error)

type route struct {
	info     hostInfo
	peer     tailnet.Identity
	addr     netip.AddrPort
	lifetime context.Context
	retire   context.CancelFunc
}

// A route belongs to the specific device and advertisement that passed the
// probe. Changing owners, endpoints or protocol retires even upgraded sockets.
func (g *gateway) probe(ctx context.Context, d tailnet.Device, addr netip.AddrPort) (identity, bool) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	tr := g.transport(d.Identity, addr, ctx)
	req, err := http.NewRequestWithContext(ctx, "GET", "http://"+addr.String()+"/host", nil)
	if err != nil {
		return identity{}, false
	}
	res, err := tr.RoundTrip(req)
	if err != nil {
		return identity{}, false
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return identity{}, false
	}
	const max = 128 << 10
	data, err := io.ReadAll(io.LimitReader(res.Body, max+1))
	var id identity
	if err != nil || len(data) > max || json.Unmarshal(data, &id) != nil || id.Home == "" || id.Version < 1 {
		return identity{}, false
	}
	parsed, err := uuid.Parse(id.ID)
	return id, err == nil && parsed.String() == id.ID
}

func (g *gateway) discover(ctx context.Context, self, peer tailnet.Device, old *route) *route {
	if peer.Online {
		// A change in address order alone must not retire healthy chat streams.
		addresses := peer.Addresses
		if old != nil && old.addr.IsValid() {
			if i := slices.Index(addresses, old.addr.Addr()); i > 0 {
				addresses = slices.Clone(addresses)
				addresses[i], addresses[0] = addresses[0], addresses[i]
			}
		}
		for _, ip := range addresses {
			if ctx.Err() != nil {
				return nil
			}
			compatible := false
			for _, local := range self.Addresses {
				if local.Is4() == ip.Is4() {
					compatible = true
					break
				}
			}
			if !compatible {
				continue
			}
			addr := netip.AddrPortFrom(ip, g.remotePort)
			id, ok := g.probe(ctx, peer, addr)
			if !ok {
				continue
			}
			return &route{info: hostInfo{identity: id, Name: peer.Name, Online: true}, peer: peer.Identity, addr: addr}
		}
	}
	if old == nil {
		return nil
	}
	return &route{info: hostInfo{identity: old.info.identity, Name: peer.Name}, peer: peer.Identity}
}

// One refresh at a time. Probes run outside the request lock.
func (g *gateway) update(ctx context.Context, s tailnet.Snapshot) View {
	view := View{State: s.State, Account: s.Account, Peers: []hostInfo{}}
	g.mu.Lock()
	if s.Self == nil || g.owner != s.Self.Identity {
		g.retireAll()
		g.owner = tailnet.Identity{}
		g.token = ""
		if s.Self != nil {
			g.owner = s.Self.Identity
			g.token = rand.Text()
		}
	}
	if s.Self == nil {
		g.mu.Unlock()
		return view
	}
	view.Owner = fmt.Sprintf("%s:%s", g.owner.UserID, g.owner.ID)
	view.Token = g.token
	view.Port = g.port
	previous := map[tailnet.Identity]*route{}
	for _, r := range g.routes {
		previous[r.peer] = r
	}
	g.mu.Unlock()
	results := make([]*route, len(s.Peers))
	var group sync.WaitGroup
	for i, p := range s.Peers {
		if p.UserID == "" || p.UserID != s.Self.UserID || p.ID == s.Self.ID {
			continue
		}
		group.Go(func() { results[i] = g.discover(ctx, *s.Self, p, previous[p.Identity]) })
	}
	group.Wait()
	next := map[string]*route{}
	for _, r := range results {
		if r == nil {
			continue
		}
		id := r.info.ID
		if other, seen := next[id]; seen {
			if other == nil || !r.info.Online {
				continue
			}
			if other.info.Online {
				view.Issue = "Multiple devices share a Unimux identity. Disable the duplicate host."
				next[id] = nil
				continue
			}
		}
		next[id] = r
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	for id, r := range next {
		if r == nil {
			delete(next, id)
			continue
		}
		view.Peers = append(view.Peers, r.info)
		if !r.info.Online || r.info.Version != g.version {
			continue
		}
		if old := g.routes[id]; old != nil && old.lifetime != nil && old.peer == r.peer && old.addr == r.addr {
			r.lifetime, r.retire = old.lifetime, old.retire
		} else {
			r.lifetime, r.retire = context.WithCancel(g.ctx)
		}
	}
	for id, r := range g.routes {
		if r.retire != nil && (next[id] == nil || next[id].lifetime != r.lifetime) {
			r.retire()
		}
	}
	g.routes = next
	sort.Slice(view.Peers, func(i, j int) bool {
		a, b := view.Peers[i], view.Peers[j]
		if a.Name == b.Name {
			return a.ID < b.ID
		}
		return a.Name < b.Name
	})
	return view
}
