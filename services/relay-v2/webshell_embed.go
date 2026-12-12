package relayv2

import (
	"embed"
	"io/fs"
)

//go:embed web-shell/embedded/index.html web-shell/sw.js web-shell/assets/cove-otter-day.webp web-shell/assets/cove-otter-night.webp web-shell/assets/apple-touch-icon.png web-shell/assets/icon-192.png web-shell/assets/icon-512.png web-shell/assets/favicon.svg web-shell/assets/favicon.ico web-shell/assets/manifest.webmanifest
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
	case "apple-touch-icon.png",
		"apple-touch-icon-precomposed.png",
		"apple-touch-icon-180x180.png",
		"apple-touch-icon-180x180-precomposed.png":
		return embeddedWebShell.Open("web-shell/assets/apple-touch-icon.png")
	case "icon-192.png":
		return embeddedWebShell.Open("web-shell/assets/icon-192.png")
	case "icon-512.png":
		return embeddedWebShell.Open("web-shell/assets/icon-512.png")
	case "favicon.svg", "favicon-dark.svg":
		return embeddedWebShell.Open("web-shell/assets/favicon.svg")
	case "favicon.ico":
		return embeddedWebShell.Open("web-shell/assets/favicon.ico")
	case "manifest.webmanifest":
		return embeddedWebShell.Open("web-shell/assets/manifest.webmanifest")
	default:
		return nil, fs.ErrNotExist
	}
}

// WebShellFS returns the embedded fixed-origin E2EE web shell assets:
// single-document inlined `index.html`, standalone `sw.js`, PWA icons/manifest,
// and day/night hero illustrations.
// Regenerate `web-shell/embedded/index.html` via `node services/relay-v2/web-shell/build-inline.mjs`.
func WebShellFS() fs.FS {
	return webShellFS{}
}
