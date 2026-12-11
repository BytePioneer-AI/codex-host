package relayv2

import (
	"embed"
	"io/fs"
)

//go:embed web-shell/embedded/index.html web-shell/sw.js web-shell/assets/cove-otter-day.webp web-shell/assets/cove-otter-night.webp
var embeddedWebShell embed.FS

type webShellFS struct{}

func (webShellFS) Open(name string) (fs.File, error) {
	switch name {
	case "index.html":
		return embeddedWebShell.Open("web-shell/embedded/index.html")
	case "sw.js":
		return embeddedWebShell.Open("web-shell/sw.js")
	case "cove-otter-day.webp":
		return embeddedWebShell.Open("web-shell/assets/cove-otter-day.webp")
	case "cove-otter-night.webp":
		return embeddedWebShell.Open("web-shell/assets/cove-otter-night.webp")
	default:
		return nil, fs.ErrNotExist
	}
}

// WebShellFS returns the embedded fixed-origin E2EE web shell assets:
// single-document inlined `index.html`, standalone `sw.js`, and day/night hero illustrations.
// Regenerate `web-shell/embedded/index.html` via `node services/relay-v2/web-shell/build-inline.mjs`.
func WebShellFS() fs.FS {
	return webShellFS{}
}
