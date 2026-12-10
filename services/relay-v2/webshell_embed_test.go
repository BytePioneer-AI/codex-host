package relayv2

import (
	"io/fs"
	"strings"
	"testing"
)

func TestWebShellFSServesSingleDocumentAndStandaloneSW(t *testing.T) {
	shellFS := WebShellFS()

	indexBytes, err := fs.ReadFile(shellFS, "index.html")
	if err != nil {
		t.Fatalf("read embedded index.html: %v", err)
	}
	html := string(indexBytes)
	if !strings.Contains(html, `<style id="shell-styles">`) {
		t.Fatalf("expected inlined #shell-styles block in embedded index.html")
	}
	if !strings.Contains(html, `<script type="module">`) {
		t.Fatalf("expected inlined module script in embedded index.html")
	}
	for _, externalRef := range []string{`href="./styles.css"`, `src="./boot.js"`, `href="./mux.js"`, `href="./crypto.js"`} {
		if strings.Contains(html, externalRef) {
			t.Fatalf("embedded index.html should not reference external %s", externalRef)
		}
	}

	swBytes, err := fs.ReadFile(shellFS, "sw.js")
	if err != nil {
		t.Fatalf("read embedded sw.js: %v", err)
	}
	sw := string(swBytes)
	if !strings.Contains(sw, "codexhost-v2-cas-v1") {
		t.Fatalf("expected embedded sw.js to contain CAS cache name")
	}
}
