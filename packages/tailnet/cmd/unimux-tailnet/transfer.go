package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"io"
	"net"
	"net/netip"
	"time"
)

// Each verified stream gets one loopback connection. Both sides prove
// possession of separate random bytes from the parent's private pipe before
// transferring any application data. The OS provides stream backpressure.
type ticket struct {
	Port   int    `json:"port"`
	Secret string `json:"secret"`
}

func offer(peer net.Conn) (ticket, error) {
	l, err := net.ListenTCP("tcp4", net.TCPAddrFromAddrPort(netip.MustParseAddrPort("127.0.0.1:0")))
	if err != nil {
		peer.Close()
		return ticket{}, err
	}
	var secret [64]byte
	rand.Read(secret[:])
	deadline := time.Now().Add(5 * time.Second)
	l.SetDeadline(deadline)
	go func() {
		defer peer.Close()
		daemon, err := l.AcceptTCP()
		l.Close()
		if err != nil {
			return
		}
		defer daemon.Close()
		daemon.SetDeadline(deadline)
		var proof [32]byte
		if _, err := io.ReadFull(daemon, proof[:]); err != nil || subtle.ConstantTimeCompare(proof[:], secret[:32]) != 1 {
			return
		}
		if _, err := daemon.Write(secret[32:]); err != nil {
			return
		}
		daemon.SetDeadline(time.Time{})
		go func() {
			io.Copy(daemon, peer)
			daemon.Close()
		}()
		io.Copy(peer, daemon)
	}()
	return ticket{Port: l.Addr().(*net.TCPAddr).Port, Secret: hex.EncodeToString(secret[:])}, nil
}
