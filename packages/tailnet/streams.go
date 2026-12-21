package tailnet

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"time"
)

type Stream struct {
	net.Conn
	PeerID   string
	owner    Identity
	incoming bool
	node     *Node
}

func (s *Stream) Close() error {
	s.node.mu.Lock()
	defer s.node.mu.Unlock()
	return s.node.drop(s)
}

func (n *Node) drop(s *Stream) error {
	delete(n.streams, s)
	return s.Conn.Close()
}

func (s Snapshot) peer(ip netip.Addr) string {
	for _, d := range s.Peers {
		if d.Online && slices.Contains(d.Addresses, ip) {
			return d.ID
		}
	}
	return ""
}

func (n *Node) verify(ctx context.Context, s Snapshot, c *Stream) string {
	if s.Self == nil || s.Self.Identity != c.owner {
		return ""
	}
	src, ok := c.LocalAddr().(*net.TCPAddr)
	if !ok || !slices.Contains(s.Self.Addresses, src.AddrPort().Addr()) {
		return ""
	}
	dst, ok := c.RemoteAddr().(*net.TCPAddr)
	if !ok {
		return ""
	}
	id := s.peer(dst.AddrPort().Addr())
	if id == "" || c.PeerID != "" && id != c.PeerID {
		return ""
	}
	who, err := n.client.WhoIs(ctx, dst.String())
	if err != nil || who.Node == nil || who.UserProfile == nil {
		return ""
	}
	peer := who.Node
	if string(peer.StableID) != id || peer.User != who.UserProfile.ID || strconv.FormatInt(int64(peer.User), 10) != s.Self.UserID ||
		!peer.MachineAuthorized || peer.Expired || len(peer.Tags) > 0 || peer.Sharer != 0 {
		return ""
	}
	return id
}

var errPeer = errors.New("Tailscale identity unavailable")

func (n *Node) admit(ctx context.Context, conn net.Conn, peer string, owner Identity, l net.Listener) (*Stream, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	stream := &Stream{Conn: conn, node: n, PeerID: peer, owner: owner, incoming: l != nil}
	if !n.closed && (l == nil || l == n.listener) {
		s, err := n.current(ctx)
		if err == nil {
			if id := n.verify(ctx, s, stream); id != "" {
				stream.PeerID = id
				n.streams[stream] = struct{}{}
				return stream, nil
			}
		}
	}
	conn.Close()
	return nil, errPeer
}

// Dial accepts only the exact tailnet address of a named peer. tsnet.Dial
// itself can also dial the system network.
func (n *Node) Dial(ctx context.Context, peer Identity, ip netip.Addr) (*Stream, error) {
	s, err := n.current(ctx)
	if err != nil || peer.ID == "" || s.Self == nil || s.Self.UserID != peer.UserID || s.peer(ip) != peer.ID {
		return nil, errPeer
	}
	dst := netip.AddrPortFrom(ip, n.port)
	conn, err := n.server.Dial(ctx, "tcp", dst.String())
	if err != nil {
		return nil, err
	}
	if conn.RemoteAddr().String() != dst.String() {
		conn.Close()
		return nil, errPeer
	}
	return n.admit(ctx, conn, peer.ID, s.Self.Identity, nil)
}

func (n *Node) Share(ctx context.Context, owner Identity, accept func(*Stream)) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.closed {
		return net.ErrClosed
	}
	s, err := n.current(ctx)
	if err != nil || s.Self == nil || s.Self.Identity != owner {
		return errPeer
	}
	n.unshare()
	l, err := n.server.Listen("tcp", ":"+strconv.Itoa(int(n.port)))
	if err != nil {
		return err
	}
	n.listener = l
	n.owner = owner
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			stream, err := n.admit(ctx, c, "", owner, l)
			cancel()
			if err == nil {
				go accept(stream)
			}
		}
	}()
	return nil
}

func (n *Node) Unshare() {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.unshare()
}

func (n *Node) unshare() {
	if n.listener == nil {
		return
	}
	n.listener.Close()
	n.listener = nil
	n.owner = Identity{}
	for c := range n.streams {
		if c.incoming {
			n.drop(c)
		}
	}
}
