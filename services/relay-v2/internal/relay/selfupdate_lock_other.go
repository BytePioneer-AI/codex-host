//go:build !unix

package relay

// acquireSelfUpdateLock is a no-op on non-Unix platforms because self-update
// only runs on Linux systemd hosts.
func acquireSelfUpdateLock(_ string) (func(), error) {
	return func() {}, nil
}
