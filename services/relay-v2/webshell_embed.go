package relayv2

import (
	"embed"
	"io/fs"
)

//go:embed web-shell/embedded/index.html web-shell/sw.js
var embeddedWebShell embed.FS

type webShellFS struct{}

func (webShellFS) Open(name string) (fs.File, error) {
	switch name {
	case "index.html":
		return embeddedWebShell.Open("web-shell/embedded/index.html")
	case "sw.js":
		return embeddedWebShell.Open("web-shell/sw.js")
	default:
		return nil, fs.ErrNotExist
	}
}

// WebShellFS returns the embedded fixed-origin E2EE web shell assets:
// single-document inlined `index.html` and standalone `sw.js`.
// Regenerate `web-shell/embedded/index.html` via `node services/relay-v2/web-shell/build-inline.mjs`.
func WebShellFS() fs.FS {
	return webShellFS{}
}
