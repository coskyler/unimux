package network

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"os"
	"sync/atomic"
	"testing"

	"github.com/coskyler/unimux/packages/tailnet"
	"tailscale.com/tsnet"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/logger"
)

// Simulate a half-open TCP connection after a route change. Existing streams
// stop receiving replies (including pong), while new connections still work.
type handoffStream struct {
	io.ReadWriteCloser
	epoch  *atomic.Uint64
	opened uint64
}

func (c *handoffStream) Read(b []byte) (int, error) {
	for {
		n, err := c.ReadWriteCloser.Read(b)
		if err != nil || c.opened == c.epoch.Load() {
			return n, err
		}
	}
}

// Playwright supplies isolated daemon fixture ports. Only the final hop into
// each daemon's test listener is simulated. Discovery, tsnet, the mobile
// gateway, WebSockets and signed media all run as they do in the app.
func TestBrowserTailnet(t *testing.T) {
	var setup struct {
		Version int
		Hosts   map[string]struct{ DaemonPort, TailnetPort uint16 }
		Native  bool
	}
	config := os.Getenv("UNIMUX_BROWSER_TAILNET")
	if config == "" {
		t.Skip("started by Playwright")
	}
	if err := json.Unmarshal([]byte(config), &setup); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"TS_AUTHKEY", "TS_AUTH_KEY", "TSNET_FORCE_LOGIN", "TS_CLIENT_ID", "TS_CLIENT_SECRET", "TS_ID_TOKEN", "TS_AUDIENCE"} {
		t.Setenv(name, "")
	}
	control := &testcontrol.Server{AllNodesSameUser: true, AllOnline: true, MagicDNSDomain: "test.test",
		DERPMap: integration.RunDERPAndSTUN(t, logger.Discard, "127.0.0.1"), Logf: logger.Discard}
	control.HTTPTestServer = httptest.NewServer(control)
	t.Cleanup(control.HTTPTestServer.Close)
	server := func(name string) *tsnet.Server {
		return &tsnet.Server{Dir: t.TempDir(), Hostname: name, ControlURL: control.HTTPTestServer.URL,
			Logf: logger.Discard, UserLogf: logger.Discard}
	}
	var path atomic.Uint64
	for name, ports := range setup.Hosts {
		host := server(name)
		listener, err := host.Listen("tcp", fmt.Sprintf(":%d", ports.TailnetPort))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { host.Close() })
		target := fmt.Sprintf("127.0.0.1:%d", ports.DaemonPort)
		proxy := &httputil.ReverseProxy{Rewrite: func(request *httputil.ProxyRequest) {
			request.Out.Host = target
			request.Out.URL.Scheme = "http"
			request.Out.URL.Host = target
		}, ModifyResponse: func(r *http.Response) error {
			if r.StatusCode == http.StatusSwitchingProtocols {
				r.Body = &handoffStream{r.Body.(io.ReadWriteCloser), &path, path.Load()}
			}
			return nil
		}, ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) { w.WriteHeader(http.StatusBadGateway) }}
		// Exercise the iOS bridge's recovery path. Let discovery succeed but
		// reject the first few connections to the development host.
		var attempts atomic.Int32
		srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if setup.Native && name == "laptop" && r.URL.Path == "/rpc" && attempts.Add(1) <= 3 {
				w.WriteHeader(http.StatusBadGateway)
				return
			}
			proxy.ServeHTTP(w, r)
		})}
		t.Cleanup(func() { srv.Close() })
		go srv.Serve(listener)
	}
	input := bufio.NewScanner(os.Stdin)
	output := json.NewEncoder(os.Stdout)
	if setup.Native {
		// On iOS the app itself is the phone node. Let the test runner give
		// tsnet its control URL through the normal process environment.
		if err := output.Encode(control.HTTPTestServer.URL); err != nil {
			t.Fatal(err)
		}
		for input.Scan() {
			if input.Text() != "stall" {
				t.Fatal("the app owns native network commands")
			}
			if err := output.Encode(path.Add(1)); err != nil {
				t.Fatal(err)
			}
		}
		if control.NumNodes() > len(setup.Hosts)+2 {
			t.Error("mobile recovery registered an extra device")
		}
		return
	}
	phone, err := tailnet.Start(server("phone"), 46898)
	if err != nil {
		t.Fatal(err)
	}
	service, err := start(phone, setup.Version, 46898)
	if err != nil {
		t.Fatal(err)
	}
	defer service.Stop(false)
	for input.Scan() {
		switch input.Text() {
		case "stall":
			path.Add(1)
		case "refresh":
			service.Refresh()
		}
		if err := output.Encode(service.Status()); err != nil {
			t.Fatal(err)
		}
	}
}
