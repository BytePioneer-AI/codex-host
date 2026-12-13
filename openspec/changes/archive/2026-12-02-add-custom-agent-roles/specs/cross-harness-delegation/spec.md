# Spec Delta: cross-harness-delegation

## ADDED Requirements

### Requirement: Delegate to a Role via `--role <slug>` with Host-side resolution
`codexhost delegate start` SHALL accept `--role <slug>` (as an alternative or complement to `--harness`). Host SHALL resolve the Role's `harnessId`, default `model`, `thinkingOptionId`, and startup `instructions` on the Host with precedence `explicit CLI flags > Role config > delegation.byHarness defaults > Harness native default`.

#### Scenario: Delegate with `--role` without repeating Harness or prompt
- **WHEN** an active Agent runs `codexhost delegate start --role reviewer --task "Review PR #123"`
- **THEN** Host SHALL resolve `reviewer` from the Role store, create a child Thread on `reviewer`'s bound Harness with `reviewer`'s Model and Thinking defaults, inject `reviewer`'s full Markdown instructions on Turn 1, and persist `roleSnapshot` on the child Thread
- **AND** the parent Agent MUST NOT be required to supply `--harness` or copy the Role's instructions into `--task`

#### Scenario: Explicit CLI flag overrides Role model
- **WHEN** a caller runs `codexhost delegate start --role reviewer --model <override-model> --task "..."`
- **THEN** Host SHALL use `<override-model>` instead of the Role's default model while still injecting `reviewer`'s instructions and persisting `roleSnapshot`

#### Scenario: Unknown Role slug fails cleanly
- **WHEN** a caller runs `codexhost delegate start --role nonexistent --task "..."`
- **THEN** Host SHALL reject the request with a structured `ROLE_NOT_FOUND` error without creating any Thread or worktree

### Requirement: `@role` mentions rewrite into LLM-mediated delegation hints
The delegation mention carrier SHALL support `subagent://codexhost-role/<slug>` links produced by the composer `@` menu. Before sending a Turn to an external Harness or native Codex, Host SHALL strip raw role carrier links to readable `@<Label>` text and append a concise delegation instruction referencing `delegate start --role <slug>` and the Role's short `description`, without injecting the Role's full Markdown `instructions` into the parent context.

#### Scenario: User mentions one or more Roles in a multi-step prompt
- **WHEN** a user submits a prompt containing `[@调研员](subagent://codexhost-role/researcher)` and `[@审查官](subagent://codexhost-role/reviewer)`
- **THEN** Host SHALL replace the carrier links with `@调研员` and `@审查官` and append a single delegation hint directing the active Agent to invoke `delegate start --role researcher` and `delegate start --role reviewer` in the user's requested order
- **AND** Host MUST NOT automatically spawn child Threads bypassing the active Agent
- **AND** Host MUST NOT inject the full instructions of `researcher` or `reviewer` into the parent Turn

#### Scenario: Role mention in composer `@` picker
- **WHEN** a user types `@` in the CH Web composer
- **THEN** Roles SHALL appear above raw Harnesses and files/threads, displaying each Role's avatar, name, 1-line responsibility, and underlying Harness
