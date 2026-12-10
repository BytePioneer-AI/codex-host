package relayv2

import (
	"embed"
	"io/fs"
)

//go:embed web-shell/index.html web-shell/styles.css web-shell/boot.js web-shell/crypto.js web-shell/mux.js web-shell/sw.js
var embeddedWebShell embed.FS

// WebShellFS returns the embedded fixed-origin E2EE web shell assets rooted at web-shell/.
func WebShellFS() fs.FS {
	sub, err := fs.Sub(embeddedWebShell, "web-shell")
	if err != nil {
		panic(err)
	}
	return sub
}
