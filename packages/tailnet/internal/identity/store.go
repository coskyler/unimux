// Package identity persists the desktop tsnet profile, including the machine
// key. Only the wrapping key needs to fit in the platform credential store.
package identity

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	"github.com/zalando/go-keyring"
	"tailscale.com/atomicfile"
	"tailscale.com/ipn"
)

const service = "app.unimux.tailnet"

type Store struct {
	dir    string
	id     string
	cipher cipher.AEAD
	mu     sync.Mutex
	state  map[ipn.StateKey][]byte
}

func Open(dir string) (*Store, error) { return open(dir, runtime.GOOS == "linux") }

func open(dir string, allowFile bool) (*Store, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	if entry, err := os.Lstat(dir); err != nil || !entry.IsDir() {
		return nil, errors.New("invalid profile directory")
	}
	if err := os.Chmod(dir, 0700); err != nil {
		return nil, err
	}
	data, err := os.ReadFile(filepath.Join(dir, "identity"))
	fresh := errors.Is(err, os.ErrNotExist)
	if err != nil && !fresh {
		return nil, err
	}
	id, key, err := wrappingKey(dir, fresh, allowFile)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		return nil, err
	}
	s := &Store{dir: dir, id: id, cipher: aead, state: make(map[ipn.StateKey][]byte)}
	if !fresh {
		raw, err := aead.Open(nil, nil, data, nil)
		if err != nil || json.Unmarshal(raw, &s.state) != nil || s.state == nil {
			return nil, errors.New("cannot open Tailscale identity")
		}
	}
	return s, nil
}

func wrappingKey(dir string, fresh, allowFile bool) (string, []byte, error) {
	path := filepath.Join(dir, "key")
	ref, err := os.ReadFile(path)
	if fresh && errors.Is(err, os.ErrNotExist) {
		id := rand.Text()
		key := make([]byte, 32)
		rand.Read(key)
		secret := hex.EncodeToString(key)
		if err := keyring.Set(service, id, secret); err != nil {
			if !allowFile {
				return "", nil, err
			}
			id = "file:" + secret
		}
		if err := atomicfile.WriteFile(path, []byte(id), 0600); err != nil {
			if !strings.HasPrefix(id, "file:") {
				keyring.Delete(service, id)
			}
			return "", nil, err
		}
		return id, key, nil
	}
	if err != nil {
		return "", nil, err
	}
	id := string(ref)
	secret, file := strings.CutPrefix(id, "file:")
	if file {
		if !allowFile {
			return "", nil, errors.New("file credentials disabled")
		}
		if err := os.Chmod(path, 0600); err != nil {
			return "", nil, err
		}
	} else {
		// Losing access to a keychain must never replace an existing identity.
		secret, err = keyring.Get(service, id)
		if err != nil {
			return "", nil, err
		}
	}
	key, err := hex.DecodeString(secret)
	if err != nil || len(key) != 32 {
		return "", nil, errors.New("invalid identity key")
	}
	return id, key, nil
}

func (s *Store) ReadState(id ipn.StateKey) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, ok := s.state[id]
	if !ok {
		return nil, ipn.ErrStateNotExist
	}
	return bytes.Clone(b), nil
}

func (s *Store) WriteState(id ipn.StateKey, b []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := maps.Clone(s.state)
	if b == nil {
		delete(next, id)
	} else {
		next[id] = bytes.Clone(b)
	}
	raw, err := json.Marshal(next)
	if err != nil {
		return err
	}
	if err := atomicfile.WriteFile(filepath.Join(s.dir, "identity"), s.cipher.Seal(nil, nil, raw, nil), 0600); err != nil {
		return err
	}
	s.state = next
	return nil
}

// Forget is called after the node has stopped writing its state.
func (s *Store) Forget() error {
	if err := os.Remove(filepath.Join(s.dir, "identity")); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if !strings.HasPrefix(s.id, "file:") {
		if err := keyring.Delete(service, s.id); err != nil && !errors.Is(err, keyring.ErrNotFound) {
			return err
		}
	}
	return os.Remove(filepath.Join(s.dir, "key"))
}
