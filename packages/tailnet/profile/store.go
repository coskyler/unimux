// Package profile persists encrypted tsnet state independently of the OS credential store.
package profile

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"sync"

	"tailscale.com/atomicfile"
	"tailscale.com/ipn"
)

type Store struct {
	dir    string
	cipher cipher.AEAD
	mu     sync.Mutex
	state  map[ipn.StateKey][]byte
}

// Open asks the platform for its key after inspecting the profile. A missing
// or locked credential must never cause an existing identity to be replaced.
func Open(dir string, wrappingKey func(fresh bool) ([]byte, error)) (*Store, error) {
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
	key, err := wrappingKey(fresh)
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
	s := &Store{dir: dir, cipher: aead, state: make(map[ipn.StateKey][]byte)}
	if !fresh {
		raw, err := aead.Open(nil, nil, data, nil)
		if err != nil || json.Unmarshal(raw, &s.state) != nil || s.state == nil {
			return nil, errors.New("cannot open Tailscale identity")
		}
	}
	return s, nil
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
