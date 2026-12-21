package identity

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/zalando/go-keyring"
	"tailscale.com/ipn"
)

func TestStore(t *testing.T) {
	keyring.MockInit()
	defer keyring.MockRestore()
	dir := t.TempDir()
	s, err := Open(dir, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.ReadState("device"); !errors.Is(err, ipn.ErrStateNotExist) {
		t.Fatal(err)
	}
	if err := s.WriteState("device", []byte("private material")); err != nil {
		t.Fatal(err)
	}
	id, err := os.ReadFile(filepath.Join(dir, "key"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := keyring.Get(service, string(id)); err != nil {
		t.Fatal("no keyring entry", err)
	}
	data, err := os.ReadFile(filepath.Join(dir, "identity"))
	if err != nil || bytes.Contains(data, []byte("device")) || bytes.Contains(data, []byte("private material")) {
		t.Fatal("identity not encrypted", err)
	}
	s, err = Open(dir, true)
	if err != nil {
		t.Fatal(err)
	}
	if data, err := s.ReadState("device"); err != nil || string(data) != "private material" {
		t.Fatal("cannot reopen", err)
	}
	if err := s.WriteState("device", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ReadState("device"); !errors.Is(err, ipn.ErrStateNotExist) {
		t.Fatal(err)
	}
	data[len(data)-1] ^= 1
	if err := os.WriteFile(filepath.Join(dir, "identity"), data, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(dir, false); err == nil {
		t.Fatal("corrupt state accepted")
	}
	if err := s.Forget(); err != nil {
		t.Fatal(err)
	}
	if _, err := keyring.Get(service, string(id)); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatal("key retained", err)
	}
	for _, name := range []string{"identity", "key"} {
		if _, err := os.Stat(filepath.Join(dir, name)); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("file retained", err)
		}
	}
}

func TestNoDowngrade(t *testing.T) {
	keyring.MockInit()
	defer keyring.MockRestore()
	dir := t.TempDir()
	if _, err := Open(dir, false); err != nil {
		t.Fatal(err)
	}
	keyring.MockInitWithError(errors.New("unavailable"))
	if _, err := Open(dir, true); err == nil {
		t.Fatal("downgraded enrolled keyring")
	}
	if _, err := Open(t.TempDir(), false); err == nil {
		t.Fatal("desktop without keyring")
	}
	dir = t.TempDir()
	s, err := Open(dir, true)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.WriteState("device", []byte("identity")); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		for _, name := range []string{"", "identity", "key"} {
			file, err := os.Stat(filepath.Join(dir, name))
			if err != nil || file.Mode().Perm()&0077 != 0 {
				t.Fatal(name, err)
			}
		}
	}
	if _, err := Open(dir, true); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(dir, false); err == nil {
		t.Fatal("unapproved file fallback")
	}
	if err := s.Forget(); err != nil {
		t.Fatal(err)
	}
}
