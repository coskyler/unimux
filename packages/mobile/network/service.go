package network

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coskyler/unimux/packages/tailnet"
	"github.com/coskyler/unimux/packages/tailnet/profile"
	"tailscale.com/tsnet"
	"tailscale.com/types/logger"
)

type node interface {
	Status(context.Context) (tailnet.Snapshot, error)
	Watch(context.Context, func()) error
	RecheckNetwork()
	Login(context.Context) (string, error)
	Dial(context.Context, tailnet.Identity, netip.Addr) (*tailnet.Stream, error)
	Logout(context.Context) error
	Close() error
}

// Service is a client only. The native shell owns opt-in and credential lifetime.
type Service struct {
	node       node
	cancel     context.CancelFunc
	workers    sync.WaitGroup
	gateway    *gateway
	changed    chan struct{}
	resetRetry atomic.Bool
	mu         sync.Mutex
	view       View
}

func networkFor(appID string) (hostname string, port uint16, err error) {
	switch appID {
	case "app.unimux.mobile.dev":
		return "unimux-mobile-dev", 46898, nil
	case "app.unimux.mobile":
		return "unimux-mobile", 46897, nil
	default:
		return "", 0, errors.New("Unknown Unimux mobile build.")
	}
}

func Start(dir, appID string, version int, key func(fresh bool) ([]byte, error)) (*Service, error) {
	hostname, port, err := networkFor(appID)
	if err != nil {
		return nil, err
	}
	store, err := profile.Open(dir, key)
	if err != nil {
		return nil, errors.New("Cannot unlock the Tailscale identity on this device.")
	}
	n, err := tailnet.Start(&tsnet.Server{Dir: dir, Store: store, Hostname: hostname, Logf: logger.Discard, UserLogf: logger.Discard}, port)
	if err != nil {
		return nil, errors.New("Could not start embedded Tailscale.")
	}
	return start(n, version, port)
}

func start(n node, version int, port uint16) (*Service, error) {
	ctx, cancel := context.WithCancel(context.Background())
	g, err := listen(ctx, version, port, func(ctx context.Context, peer tailnet.Identity, addr netip.Addr) (net.Conn, error) {
		return n.Dial(ctx, peer, addr)
	})
	if err != nil {
		cancel()
		n.Close()
		return nil, errors.New("Cannot open the local connection to Unimux.")
	}
	s := &Service{node: n, cancel: cancel, gateway: g, changed: make(chan struct{}, 1), view: View{State: "connecting", Peers: []hostInfo{}}}
	s.workers.Go(func() {
		for ctx.Err() == nil {
			n.Watch(ctx, s.wake)
			select {
			case <-ctx.Done():
				return
			case <-time.After(5 * time.Second):
			}
		}
	})
	s.workers.Go(func() { s.discover(ctx) })
	s.wake()
	return s, nil
}

// Sharing can change without a Tailscale map change. An explicit refresh also
// runs on foregrounding, independently of the periodic discovery interval.
func (s *Service) discover(ctx context.Context) {
	const interval = 20 * time.Second
	timer := time.NewTimer(interval)
	defer timer.Stop()
	retry := time.Second
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.changed:
			if s.resetRetry.Swap(false) {
				retry = time.Second
			}
		case <-timer.C:
		}
		timeout, done := context.WithTimeout(ctx, 5*time.Second)
		snap, err := s.node.Status(timeout)
		done()
		if err != nil {
			snap = tailnet.Snapshot{State: "connecting"}
		}
		v := s.gateway.update(ctx, snap)
		if err != nil {
			v.Issue = "Cannot read the Tailscale connection. Retrying…"
		}
		s.mu.Lock()
		s.view = v
		s.mu.Unlock()
		// A handoff may complete just after the first probe. Retry promptly
		// without permanently polling offline computers more often.
		unreachable := v.State == "connecting" || (v.State == "connected" && len(v.Peers) == 0)
		for _, peer := range v.Peers {
			unreachable = unreachable || !peer.Online
		}
		if unreachable {
			timer.Reset(retry)
			retry = min(2*retry, interval)
		} else {
			timer.Reset(interval)
			retry = time.Second
		}
	}
}

// Refresh comes from the platform or user. IPN notifications only wake
// discovery, otherwise a network check could cause a feedback loop.
func (s *Service) Refresh() {
	s.node.RecheckNetwork()
	s.gateway.checkStreams()
	// A new path must not inherit the backoff of a sleeping computer.
	s.resetRetry.Store(true)
	s.wake()
}

func (s *Service) wake() {
	select {
	case s.changed <- struct{}{}:
	default:
	}
}

func (s *Service) Status() View {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.view
}

func (s *Service) Login() (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	url, err := s.node.Login(ctx)
	if err != nil {
		return "", errors.New("Cannot open the Tailscale sign-in page. Refresh and try again.")
	}
	return url, nil
}

func (s *Service) Stop(logout bool) error {
	s.cancel()
	s.workers.Wait()
	s.gateway.close()
	if !logout {
		return s.node.Close()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	return s.node.Logout(ctx)
}
