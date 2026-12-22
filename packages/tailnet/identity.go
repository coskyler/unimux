package tailnet

import (
	"net/netip"
	"slices"
	"strconv"
	"strings"

	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/net/tsaddr"
)

// Identity binds a stable node to its owner, including across map updates.
type Identity struct {
	ID     string `json:"id"`
	UserID string `json:"userId"`
}

type Device struct {
	Identity
	Name      string       `json:"name"`
	Online    bool         `json:"online"`
	Addresses []netip.Addr `json:"addresses"`
}

type Snapshot struct {
	State   string   `json:"state"`
	Account string   `json:"account,omitempty"`
	Self    *Device  `json:"self,omitempty"`
	Peers   []Device `json:"peers"`
}

func (s Snapshot) peer(ip netip.Addr) Identity {
	for _, d := range s.Peers {
		if d.Online && slices.Contains(d.Addresses, ip) {
			return d.Identity
		}
	}
	return Identity{}
}

// MachineAuthorized governs the local backend's approval state. It can be
// absent on peers, whose WhoIs identity must match the current network map.
func (id Identity) matchesWhoIs(who *apitype.WhoIsResponse) bool {
	if who == nil || who.Node == nil || who.UserProfile == nil {
		return false
	}
	p := who.Node
	return string(p.StableID) == id.ID && p.User == who.UserProfile.ID &&
		strconv.FormatInt(int64(p.User), 10) == id.UserID &&
		!p.Expired && len(p.Tags) == 0 && p.Sharer == 0
}

func device(p *ipnstate.PeerStatus) *Device {
	if p == nil || p.ID == "" || p.UserID <= 0 || p.Expired || p.IsTagged() || p.AltSharerUserID != 0 {
		return nil
	}
	name, _, _ := strings.Cut(p.DNSName, ".")
	if name == "" {
		name = p.HostName
	}
	d := &Device{Identity: Identity{ID: string(p.ID), UserID: strconv.FormatInt(int64(p.UserID), 10)}, Name: name, Online: p.Online}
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

func snapshot(st *ipnstate.Status) Snapshot {
	s := Snapshot{State: "connecting", Peers: []Device{}}
	switch st.BackendState {
	case "NeedsLogin":
		s.State = "signIn"
	case "NeedsMachineAuth":
		s.State = "approval"
	case "Running":
		self := device(st.Self)
		if self == nil {
			s.State = "restricted"
			return s
		}
		if !self.Online {
			return s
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
	return s
}
