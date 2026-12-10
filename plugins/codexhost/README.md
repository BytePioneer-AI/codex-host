# CodexHost agent plugin

Installable agent skills for [CodexHost](https://chost.dev/en).

## Skills

| Skill | Use when |
| --- | --- |
| `codexhost-cli` | Installing, launching, and checking the `codexhost` CLI / local Host |
| `codexhost-delegate` | Finding the supported CLI delegation commands |
| `codexhost-mcp` | Connecting Claude Code, Codex, or other HTTP MCP clients to the Host |
| `codexhost-external-clients` | Named client tokens, localhost HTTP API, and completion events |

## MCP

Installing the plugin does not register or start an MCP server. Follow the [MCP skill](skills/codexhost-mcp/SKILL.md) to connect a client directly to the running Host, without changing the plugin cache.

## Logo

`assets/logo.svg` is the official CodexHost mark from `apps/wiki/public/logo.svg`. Both Codex icon fields use `assets/logo.png`, a copy of `apps/web-ui/apps/web/public/icon-512.png`.
