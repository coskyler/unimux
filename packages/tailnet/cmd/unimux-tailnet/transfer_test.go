package main

import (
	"bytes"
	"encoding/hex"
	"io"
	"net"
	"strconv"
	"testing"
	"time"
)

func TestTransfer(t *testing.T) {
	for _, valid := range []bool{false, true} {
		remote, helper := net.Pipe()
		defer remote.Close()
		remote.SetDeadline(time.Now().Add(3 * time.Second))
		token, err := offer(helper)
		if err != nil {
			t.Fatal(err)
		}
		address := net.JoinHostPort("127.0.0.1", strconv.Itoa(token.Port))
		daemon, err := net.Dial("tcp", address)
		if err != nil {
			t.Fatal(err)
		}
		defer daemon.Close()
		daemon.SetDeadline(time.Now().Add(3 * time.Second))
		secret, err := hex.DecodeString(token.Secret)
		if err != nil || len(secret) != 64 {
			t.Fatal("missing proof", err)
		}
		if !valid {
			secret[0] ^= 1
		}
		if _, err := daemon.Write(append(bytes.Clone(secret[:32]), "client"...)); err != nil {
			t.Fatal(err)
		}
		read := func(conn net.Conn, expected []byte) {
			data := make([]byte, len(expected))
			if _, err := io.ReadFull(conn, data); err != nil || !bytes.Equal(data, expected) {
				t.Fatal("bad stream", err)
			}
		}
		if valid {
			read(daemon, secret[32:])
			read(remote, []byte("client"))
			if _, err := remote.Write([]byte("server")); err != nil {
				t.Fatal(err)
			}
			read(daemon, []byte("server"))
			daemon.Close()
		}
		if _, err := remote.Read(make([]byte, 1)); err != io.EOF {
			t.Fatal("peer left open", err)
		}
		if c, err := net.Dial("tcp", address); err == nil {
			c.Close()
			t.Fatal("reusable ticket")
		}
	}
}
