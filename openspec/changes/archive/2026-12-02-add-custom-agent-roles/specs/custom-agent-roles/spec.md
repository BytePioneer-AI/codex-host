# custom-agent-roles Specification

## Purpose

Defines declarative, reusable Custom Roles (`角色 / Roles`) layered over existing Harnesses in `codexhost`, including global `SKILL.md`-style Markdown storage, 3 curated built-in defaults, first-turn instruction injection, immutable Thread role snapshots, and CH Web management and selection.

## ADDED Requirements

### Requirement: Declarative global Role definitions in Markdown with YAML frontmatter
Host SHALL store user Roles as global Markdown files with YAML frontmatter under `~/.codexhost/roles/<slug>.md`, where frontmatter holds structured metadata (`name`, `description`, `harnessId`, optional `model`, `thinkingOptionId`, `avatar`, `accentColor`) and the Markdown body holds arbitrarily long `instructions`.

#### Scenario: Save and reload a Role with long Markdown instructions
- **WHEN** a user saves a Role whose Markdown body contains multi-section workflow rules, tables, and Skill references
- **THEN** Host SHALL write `~/.codexhost/roles/<slug>.md` atomically via temp file and rename
- **AND** reloading the Role SHALL return the exact metadata and Markdown body without truncating or reformatting its content

#### Scenario: Skip malformed Role files without breaking listing
- **WHEN** one file in `~/.codexhost/roles/` has invalid YAML frontmatter or missing required fields
- **THEN** Host SHALL skip the malformed entry, record a diagnostic warning, and still return all valid Roles

#### Scenario: Delete a Role removes its file cleanly
- **WHEN** a user deletes an existing Role by slug
- **THEN** Host SHALL remove `~/.codexhost/roles/<slug>.md` and omit it from subsequent Role listings

### Requirement: Curated editable built-in default Roles
On first initialization when no Roles initialization marker exists, Host SHALL seed 3 built-in default Roles (`lead` / 指挥者, `reviewer` / 审查官, and `researcher` / 调研员) bound to an available installed Harness. Users SHALL be able to edit or delete any seeded Role, and Host MUST NOT re-create a Role after the user deletes it.

#### Scenario: Seed defaults once on fresh installation
- **WHEN** Host initializes the Role store for the first time and no initialization marker exists
- **THEN** Host SHALL create the 3 built-in default Roles and persist an initialization marker
- **AND** subsequent Host restarts SHALL NOT re-seed Roles deleted or edited by the user

#### Scenario: Seeded default Harness binding adapts to installed Harnesses
- **WHEN** Host seeds built-in Roles on a machine where only a subset of Harnesses are installed
- **THEN** each seeded Role SHALL bind to an available installed Harness rather than an unavailable hardcoded Harness ID

### Requirement: Role-based Thread creation injects instructions and freezes an immutable snapshot
Starting a new standalone or delegated Thread from a Role SHALL create a normal independent Thread belonging to the Role's bound Harness, inject the Role's `instructions` on Turn 1 via the existing hidden/folded prefix injection path so user message bubbles remain clean, and persist an immutable `roleSnapshot` (`slug`, `name`, `avatar`, `accentColor`) on the Thread record. Editing or deleting a Role MUST NOT alter or break existing Threads.

#### Scenario: Standalone Thread created from a Role
- **WHEN** a user selects a Role in the New Thread picker and sends their first message
- **THEN** Host SHALL create a Thread for the Role's bound Harness with the Role's default Model and Thinking configuration (unless overridden by the user before send)
- **AND** Turn 1 SHALL deliver the Role's Markdown instructions wrapped as a folded injected prefix before the user's message
- **AND** the persisted Thread record SHALL store an immutable `roleSnapshot`

#### Scenario: Role edited or deleted after Threads already exist
- **WHEN** a user renames, changes the Harness/Model of, or deletes a Role
- **THEN** existing Threads created from that Role SHALL continue rendering their original `roleSnapshot` name and avatar and remain fully interactive
- **AND** only Threads created after the edit SHALL use the updated Role definition

### Requirement: CH Web Roles management and side-by-side Harness selection
CH Web SHALL expose Roles as a peer option group alongside native Harnesses in the New Thread Harness selector, provide a sidebar `Roles` (`角色`) badge-gallery view with a live-preview editor drawer supporting 16 built-in needle-felted wool otter avatars and custom image uploads, and render the Role's avatar on Role-created Threads and delegated child Threads while keeping native Harness/Model controls uncluttered.

#### Scenario: Pick a Role side-by-side with native Harnesses
- **WHEN** a user opens the New Thread Harness selector in CH Web
- **THEN** Roles SHALL appear in a top group above native Harnesses, each showing its avatar, Role name, and underlying Harness sub-label
- **AND** selecting a Role SHALL pre-fill the draft's Harness, Model, and Thinking settings while allowing per-Thread Model adjustment before sending

#### Scenario: Create or edit a Role in the Roles badge gallery
- **WHEN** a user opens the sidebar `Roles` view and clicks a Role card or `+ New Role`
- **THEN** CH Web SHALL open a two-pane inspector showing a live preview of the Role badge card on the left and a concise editor (identity, Harness/Model controls, expandable full Markdown instructions) on the right
- **AND** saving SHALL persist the Role via Host RPC and immediately update the gallery, New Thread selector, and `@` mention menu
