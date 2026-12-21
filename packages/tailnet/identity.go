package tailnet

import (
	"errors"
	"net/netip"
	"strconv"
	"strings"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/net/tsaddr"
)

type Device struct {
	ID        string       `json:"id"`
	Name      string       `json:"name"`
	UserID    string       `json:"userId"`
	Online    bool         `json:"online"`
	Addresses []netip.Addr `json:"addresses"`
}

type Snapshot struct {
	State   string   `json:"state"`
	Account string   `json:"account,omitempty"`
	Self    *Device  `json:"self,omitempty"`
	Peers   []Device `json:"peers"`
}

func device(p *ipnstate.PeerStatus) *Device {
	if p == nil || p.ID == "" || p.UserID <= 0 || p.Expired || p.IsTagged() || p.AltSharerUserID != 0 {
		return nil
	}
	name, _, _ := strings.Cut(p.DNSName, ".")
	if name == "" {
		name = p.HostName
	}
	d := &Device{ID: string(p.ID), Name: name, UserID: strconv.FormatInt(int64(p.UserID), 10), Online: p.Online}
	for _, ip := range p.TailscaleIPs {
		if ip.Zone() == "" && !ip.Is4In6() && tsaddr.IsTailscaleIP(ip) {
			d.Addresses = append(d.Addresses, ip)
		}
	}
	if len(d.Addresses) == 0 {
		return nil
	}
	if d.Name == "" {
		d.Name = d.Addresses[0].String()
	}
	return d
}

func snapshot(st *ipnstate.Status) (Snapshot, error) {
	s := Snapshot{State: "connecting", Peers: []Device{}}
	switch st.BackendState {
	case "NeedsLogin":
		s.State = "signIn"
	case "NeedsMachineAuth":
		s.State = "approval"
	case "Running":
		self := device(st.Self)
		if self == nil {
			return s, errors.New("a personal Tailscale account is required")
		}
		if !self.Online {
			return s, nil
		}
		s.Self = self
		s.Account = st.User[st.Self.UserID].LoginName
		s.State = "connected"
		names := map[string]int{strings.ToLower(self.Name): 1}
		for _, p := range st.Peer {
			if d := device(p); d != nil && d.UserID == self.UserID && d.ID != self.ID {
				s.Peers = append(s.Peers, *d)
				names[strings.ToLower(d.Name)]++
			}
		}
		for i := range s.Peers {
			d := &s.Peers[i]
			if names[strings.ToLower(d.Name)] > 1 {
				d.Name += " (" + d.Addresses[0].String() + ")"
			}
		}
	}
	return s, nil
}
