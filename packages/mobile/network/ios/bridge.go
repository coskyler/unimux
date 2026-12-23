//go:build ios

// The archive exposes control operations only. Chat frames and media stream
// directly between WebKit and the process-private loopback gateway.
package main

/*
#cgo LDFLAGS: -framework Security -framework Foundation -framework Network
int profileKey(int create, void *buffer);
int removeProfileKey(void);
void watchPath(unsigned long long generation);
void stopWatchingPath(void);
*/
import "C"

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"unsafe"

	"github.com/coskyler/unimux/packages/mobile/network"
)

var service *network.Service
var commands sync.Mutex
var generation C.ulonglong

//export unimuxPathChanged
func unimuxPathChanged(source C.ulonglong) {
	commands.Lock()
	defer commands.Unlock()
	if service != nil && source == generation {
		service.Refresh()
	}
}

func key(fresh bool) ([]byte, error) {
	buf := make([]byte, 32)
	create := 0
	if fresh {
		create = 1
		rand.Read(buf)
	}
	if C.profileKey(C.int(create), unsafe.Pointer(&buf[0])) != 0 {
		return nil, errors.New("keychain unavailable")
	}
	return buf, nil
}

func stop(logout bool) error {
	C.stopWatchingPath()
	err := service.Stop(logout)
	service = nil
	return err
}

func run(dir, appID, action string, version int) (any, error) {
	commands.Lock()
	defer commands.Unlock()
	if !filepath.IsAbs(dir) || version <= 0 {
		return nil, errors.New("Invalid mobile profile.")
	}
	dir = filepath.Join(dir, "tailnet")
	switch action {
	case "restart":
		// A late retry cannot re-enable networking after the user opts out.
		if service == nil {
			return nil, errors.New("Tailscale is turned off.")
		}
		if err := stop(false); err != nil {
			return nil, errors.New("Could not close the previous Tailscale connection.")
		}
		fallthrough
	case "start":
		if service == nil {
			s, err := network.Start(dir, appID, version, key)
			if err != nil {
				return nil, err
			}
			service = s
			generation++
			C.watchPath(generation)
		}
	case "stop", "logout":
		var err error
		if service != nil {
			err = stop(action == "logout")
		} else if action == "logout" {
			// A missing Keychain item prevents remote logout, but the user
			// can still explicitly clear the unreadable local profile.
			err = errors.New("no active identity")
		}
		if action == "logout" {
			removed := os.RemoveAll(dir)
			if C.removeProfileKey() != 0 || removed != nil {
				return nil, errors.New("Could not erase the Tailscale identity. Unlock the device and retry.")
			}
			if err != nil {
				return nil, errors.New("Signed out locally. Remove this device from the Tailscale admin console.")
			}
		}
		return nil, nil
	case "status", "refresh", "login":
		if service == nil {
			return nil, errors.New("Tailscale is turned off.")
		}
		if action == "login" {
			return service.Login()
		}
		if action == "refresh" {
			service.Refresh()
		}
	default:
		return nil, errors.New("Unknown network operation.")
	}
	return service.Status(), nil
}

//export unimuxNetwork
func unimuxNetwork(path, appID, op *C.char, version C.int) *C.char {
	value, err := run(C.GoString(path), C.GoString(appID), C.GoString(op), int(version))
	reply := map[string]any{"result": value}
	if err != nil {
		reply = map[string]any{"error": err.Error()}
	}
	data, _ := json.Marshal(reply)
	return C.CString(string(data))
}
func main() {}
