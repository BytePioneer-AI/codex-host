# CodexHost agent plugin

Installable agent skills (and an optional MCP bridge) for [CodexHost](https://chost.dev/en).

## Skills

| Skill | Use when |
| --- | --- |
| `codexhost-cli` | Installing, launching, and checking the `codexhost` CLI / local Host |
| `codexhost-delegate` | Delegating tasks to Harnesses, reading Threads, steering / interrupting turns |
| `codexhost-mcp` | Connecting Claude Code, Claude Desktop, or other MCP clients to the Host |
| `codexhost-external-clients` | Named client tokens, localhost HTTP API, and completion events |

## MCP

`.mcp.json` points at the Host Streamable HTTP MCP on `http://127.0.0.1:4398/mcp` through `mcp-remote`. Replace `REPLACE_WITH_CODEXHOST_CLIENT_TOKEN` after running `codexhost client add <name>`, and keep Codex Desktop or `codexhost web` running.

## Logo

`assets/logo.svg` is the official CodexHost mark from `apps/wiki/public/logo.svg`. `assets/logo.png` and `assets/composer-icon.png` are copies of the product icon from `apps/web-ui/apps/web/public/icon-512.png`.
