package profile

import (
	"bytes"
	"errors"
	"testing"
)

func TestPlatformKey(t *testing.T) {
	path := t.TempDir()
	key := bytes.Repeat([]byte{9}, 32)
	open := func(fresh bool, secret []byte, failure error) (*Store, error) {
		return Open(path, func(create bool) ([]byte, error) {
			if create != fresh {
				t.Fatalf("create = %v", create)
			}
			return secret, failure
		})
	}
	s, err := open(true, key, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.WriteState("node", []byte("original")); err != nil {
		t.Fatal(err)
	}
	locked := errors.New("locked")
	if _, err = open(false, nil, locked); !errors.Is(err, locked) {
		t.Fatal("lost credential error", err)
	}
	if _, err = open(false, make([]byte, 32), nil); err == nil {
		t.Fatal("wrong key accepted")
	}
	s, err = open(false, key, nil)
	if err != nil {
		t.Fatal(err)
	}
	data, err := s.ReadState("node")
	if err != nil || string(data) != "original" {
		t.Fatal("existing identity changed", err)
	}
}
