//go:build unimux_integration

package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zalando/go-keyring"
	"tailscale.com/envknob"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/logger"
)

// The test binary is its own child process. The shipped helper has no control
// server override, test credentials or relay switches.
func TestMain(m *testing.M) {
	if len(os.Args) > 5 && os.Args[1] == "--embedded-test" {
		keyring.MockInitWithError(errors.New("no credential store in test"))
		envknob.Setenv("TS_DEBUG_ALWAYS_USE_DERP", os.Args[3])
		p := profile{controlURL: os.Args[2], allowFile: true}
		p.parse(os.Args[5:])
		p.name = os.Args[4]
		p.run(os.Stdin, os.Stdout)
		return
	}
	os.Exit(m.Run())
}

func TestDaemonNetwork(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, relay := range []string{"false", "true"} {
		t.Run("force-relay="+relay, func(t *testing.T) {
			c := &testcontrol.Server{RequireAuth: true, AllNodesSameUser: true, AllOnline: true, MagicDNSDomain: "test.test", Logf: logger.Discard, DERPMap: integration.RunDERPAndSTUN(t, logger.Discard, "127.0.0.1")}
			c.HTTPTestServer = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasPrefix(r.URL.Path, "/auth/") && c.CompleteAuth(r.URL.Path) {
					w.WriteHeader(204)
					return
				}
				c.ServeHTTP(w, r)
			}))
			c.HTTPTestServer.Start()
			defer c.HTTPTestServer.Close()
			ctx, cancel := context.WithTimeout(t.Context(), 100*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, "node", filepath.Join("..", "..", "..", "..", "scripts", "test-tailnet.mjs"), exe, c.HTTPTestServer.URL, relay, t.TempDir())
			cmd.WaitDelay = time.Second
			output, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("daemon integration: %v\n%s", err, output)
			}
			t.Log(string(output))
		})
	}
}
