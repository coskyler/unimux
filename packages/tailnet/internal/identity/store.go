// Package identity persists the desktop tsnet profile, including the machine
// key. Only the wrapping key needs to fit in the platform credential store.
package identity

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/coskyler/unimux/packages/tailnet/profile"
	"github.com/zalando/go-keyring"
	"tailscale.com/atomicfile"
)

const service = "app.unimux.tailnet"

type Store struct {
	*profile.Store
	dir string
	id  string
}

func Open(dir string, allowFile bool) (*Store, error) {
	var id string
	state, err := profile.Open(dir, func(fresh bool) ([]byte, error) {
		ref, key, err := wrappingKey(dir, fresh, allowFile)
		id = ref
		return key, err
	})
	if err != nil {
		return nil, err
	}
	return &Store{Store: state, dir: dir, id: id}, nil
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
