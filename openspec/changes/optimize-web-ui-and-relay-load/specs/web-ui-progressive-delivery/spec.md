# Spec Delta

## Purpose

Defines observable progressive loading, first-paint payload discipline, on-demand feature/locale delivery, and external extension compatibility for the CodexHost Web UI so both local and remote sessions open quickly without losing functionality.

## ADDED Requirements

### Requirement: First-Paint Payload Budget and Progressive Loading
The production Web UI SHALL deliver the initial shell, active workspace list, and active conversation view within a bounded first-paint transfer budget without blocking on unopened secondary panels, document viewers, math renderers, or syntax highlighters. Heavy non-critical features MUST load on demand when triggered by user action or rendered content.

#### Scenario: Cold open of a standard conversation view
- **WHEN** a user opens the Web UI with an empty browser cache to view or start a conversation
- **THEN** the initial critical transfer excludes unopened secondary pages (group chat, remote peers, extensions manager, agent roles, settings, right-sidebar panels), math rendering, and syntax highlighting grammars, and renders the interactive conversation shell without error

#### Scenario: User renders a message containing code blocks or math formulas
- **WHEN** a conversation message containing fenced code blocks or math expressions is displayed
- **THEN** the text renders immediately without blocking initial paint, and syntax highlighting or math formatting loads asynchronously and enhances the rendered block in place

#### Scenario: User opens an on-demand secondary page or sidebar panel
- **WHEN** the user clicks to open Group Chat, Remote Peers, Extensions, Agent Roles, Voice/Screenshot tools, Settings, or any right-sidebar tab (Files, Document Preview, Terminal, Browser, Git)
- **THEN** the required feature chunk loads on demand and the feature behaves identically to an eagerly bundled view

### Requirement: Active-Language Locale Delivery
The Web UI SHALL load only the active user language pack during initial startup and MUST load alternate language packs on demand when the user switches languages.

#### Scenario: Initial startup in Chinese or English
- **WHEN** the Web UI starts with Chinese selected as the active locale
- **THEN** the initial transfer fetches the Chinese locale bundle without eagerly fetching the English locale bundle

#### Scenario: Runtime language switch
- **WHEN** the user switches the interface language in settings
- **THEN** the target language bundle is fetched on demand and all visible UI labels update cleanly

### Requirement: External Web UI Extension Compatibility
Compiling built-in Web UI plugins statically MUST NOT break discovery, loading, shared runtime singletons, or failure isolation of externally installed Web UI extensions.

#### Scenario: External third-party extension installed alongside built-in UI
- **WHEN** one or more external Web UI extensions are installed on the host and the user opens the Web UI
- **THEN** the runtime extension loader initializes on demand, loads external extensions with shared UI/runtime singletons, and isolates extension load failures without crashing built-in pages

#### Scenario: No external extensions installed
- **WHEN** no external Web UI extensions are installed on the host
- **THEN** the Web UI boots directly from the unified static bundle without requesting a legacy combined built-in plugin bundle or injecting per-plugin runtime style tags

### Requirement: Production Build Hygiene and Worker Isolation
Production Web UI builds SHALL exclude development-only hot-reload modules, omit legacy redundant font formats when modern compressed font formats are available, and keep heavy document-parsing workers isolated from the main application bundle and thread.

#### Scenario: Production Web UI inspection
- **WHEN** a production Web UI bundle is built and served
- **THEN** development hot-reload scripts are absent, legacy uncompressed math fonts are excluded, and PDF/spreadsheet preview workers load only when a matching document is opened
