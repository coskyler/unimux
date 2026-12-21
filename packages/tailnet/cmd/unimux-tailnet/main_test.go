package main

import (
	"encoding/json"
	"io"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/zalando/go-keyring"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/logger"
)

func TestControl(t *testing.T) {
	for _, name := range []string{"TS_AUTHKEY", "TS_AUTH_KEY", "TSNET_FORCE_LOGIN", "TS_CLIENT_ID", "TS_CLIENT_SECRET", "TS_ID_TOKEN", "TS_AUDIENCE"} {
		t.Setenv(name, "")
	}
	keyring.MockInit()
	defer keyring.MockRestore()
	control := &testcontrol.Server{RequireAuth: true, AllNodesSameUser: true, AllOnline: true, MagicDNSDomain: "test.test", Logf: logger.Discard, DERPMap: integration.RunDERPAndSTUN(t, logger.Discard, "127.0.0.1")}
	control.HTTPTestServer = httptest.NewUnstartedServer(control)
	control.HTTPTestServer.Start()
	defer control.HTTPTestServer.Close()
	dir := t.TempDir()
	input, send := io.Pipe()
	read, output := io.Pipe()
	defer read.Close()
	defer send.Close()
	done := make(chan struct{})
	go func() {
		profile{dir: dir, name: "test", port: 46897, controlURL: control.HTTPTestServer.URL}.run(input, output)
		output.Close()
		close(done)
	}()
	dec := json.NewDecoder(read)
	call := func(id int, op string) map[string]any {
		t.Helper()
		if err := json.NewEncoder(send).Encode(map[string]any{"id": id, "op": op}); err != nil {
			t.Fatal(err)
		}
		for {
			var m map[string]any
			if err := dec.Decode(&m); err != nil {
				t.Fatal(err)
			}
			if m["event"] == "changed" {
				continue
			}
			if m["id"] != float64(id) {
				t.Fatal("unexpected reply")
			}
			return m
		}
	}
	if call(1, "share")["error"] == nil {
		t.Fatal("share without enrollment")
	}
	if call(2, "status")["result"].(map[string]any)["account"] != nil {
		t.Fatal("unexpected account")
	}
	link, ok := call(3, "login")["result"].(string)
	if !ok || !control.CompleteAuth(link) {
		t.Fatal("no interactive sign-in")
	}
	until := time.Now().Add(10 * time.Second)
	for {
		result := call(4, "status")["result"].(map[string]any)
		if result["state"] == "connected" {
			break
		}
		if time.Now().After(until) {
			t.Fatal("pending login")
		}
		time.Sleep(50 * time.Millisecond)
	}
	if call(5, "logout")["error"] != nil {
		t.Fatal("logout failed")
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("helper did not exit")
	}
}
