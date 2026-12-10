---
name: codexhost-delegate
description: Find the supported CodexHost CLI commands for delegation when the Host-managed skill is not available.
---

# CodexHost delegation

If CodexHost has installed its `codexhost-delegation` skill, use that skill first. This marketplace skill is only a pointer for clients that do not load the Host-managed skill.

Start Codex Desktop or `codexhost web` if the Host is not running. Use the installed CLI as the source of truth for commands and flags:

```bash
codexhost delegate --help
```
