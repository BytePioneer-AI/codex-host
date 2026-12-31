import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

import { codexhostDataDirectory } from "./external-clients.js";

const SKILL_VERSION = 11;
export const SIDEBAR_BROWSER_SKILL_NAME = "codexhost-browser";
export const PREVIOUS_MANAGED_DIGESTS: readonly string[] = [
  "22517ae95809c0a7bf8bc55418f9fe8e412cbc1c5f72ac7daa479e32dce54f8a",
  "817c9e5c87817c4b24f450a71ddfccdb54641ae2d174412fc8665dfaca8677ff",
  "0ba339c506941f4444562de223847eb9c82fd46eebed9224a6e9a95b759fdb3f",
  "fc34395d95cd73f3ff740e12afd6de4d5e9a3791dae6955c6d6811f2a8b8e381",
  "ad1c7e8065ce21a441eeaae4871b4cf19a8378bf66b9ed8cf02af98009b9ef6b",
  "c67da95df5d9295f0bb1165d36b4b797dbdadd4239bf9d87fd0d439603d47ea6",
  "e1ccf041c563e9e109a8386528aa3aa6e4db35f295c41679ba2b0d104e5501b5",
  "d5218587837f6a6b8d0cbc5b9e093fb43fcfffe1b1d725ad2e716d7f529d4aee",
  "dd35166fca5da727923b17fd77043a7eac8ec457a40b361435f5b54d000f3d6b",
];

export const CODEXHOST_BROWSER_SKILL = `---
name: ${SIDEBAR_BROWSER_SKILL_NAME}
version: ${SKILL_VERSION}
description: >
  Control the built-in CodexHost sidebar browser shared live with the user via
  the codexhost browser CLI. Use for local web app debugging, real-browser UI
  interaction, desktop/mobile screenshot verification, or inspecting and operating
  live web apps and admin consoles. Not for static code reading, CLI/unit tests,
  or simple curl/HTTP checks.
---

# CodexHost Sidebar Browser

Invoke the CLI through \`CODEXHOST_CLI_PATH\` using the native quoting rules for
your shell (keep quotes whenever the executable path or \`--out\` path contains
spaces):

- macOS / Linux (POSIX sh/bash/zsh): \`"$CODEXHOST_CLI_PATH" browser <command> ...\`
- Windows PowerShell: \`& $env:CODEXHOST_CLI_PATH browser <command> ...\`
- Windows cmd.exe: \`"%CODEXHOST_CLI_PATH%" browser <command> ...\`

Run \`browser --help\` or \`browser <command> --help\` for full option syntax.

## Recommended Workflow

1. **Open or attach to a page**:
   - \`browser open <url>\` opens or reuses your bound collaborative tab and brings it into the user's sidebar. **Default to the built-in sidebar browser** for local dev servers, UI screenshots, and general browsing. Switch to the user's real Chrome (\`--target chrome\` or an existing \`chrome:<instanceId>:<tabId>\` tab listed by \`browser tabs\`) only when the user asks to use their real Chrome, clicks "Use local Chrome", or shares a matching Chrome tab. Pass \`open --no-snapshot\` when you plan to inspect via \`run-code\` or \`screenshot\` right away (skips the initial accessibility snapshot while keeping navigation, settle, and error diagnostics).
   - Omit \`--viewport\` for normal interactive work so desktop tabs automatically fill the sidebar height with a readable desktop width. Pass \`--new\` for a fresh tab, \`--viewport 1280x800\` or \`--device phone\` (\`390x844\`, touch + mobile UA) when locking exact dimensions for screenshot verification, and \`--viewport auto\` afterward to restore automatic sidebar height filling.
   - Use \`browser tabs\` to list active collaborative tabs or attach via \`--tab <key>\`.
2. **Inspect structure first**:
   - \`browser snapshot\` returns an interactive, modal-first accessibility tree with short element refs (\`e1\`, \`f1e2\`, ...).
   - If the output is marked \`modalScoped\`, dismiss or handle the blocking dialog/cookie banner first before acting on background elements (pass \`--full\` only when you genuinely need the background tree).
3. **Batch actions with \`run\`**:
   - Prefer one \`browser run --steps '<json>'\` (or \`--file <path|->\`) call over repeated single-step calls.
   - \`run\` includes bounded network settle (default ~1.5s, tunable with \`--settle-ms\`) and returns an incremental snapshot diff plus any network/console/page errors.
   - Supported step actions: \`click\`, \`fill\`, \`type\`, \`press\`, \`hover\`, \`select\`, \`check\`, \`drag\`, \`dialog\`, \`scroll\`, and \`wait\`. Target elements by \`ref\` (preferred), \`selector\`, or \`role\` + \`name\`.
   - Exact formats for structured steps:
     - \`select\`: \`{"action":"select","ref":"e5","value":"available"}\` (or \`"values":["a","b"]\` for multi-select).
     - \`drag\`: \`{"action":"drag","fromRef":"e1","toRef":"e2"}\` (also accepts \`fromSelector\`/\`toSelector\` or \`fromRole\`/\`toRole\`).
     - \`dialog\`: \`{"action":"dialog","decision":"accept"|"dismiss","promptText":"..."}\` (or \`"accept":true|false\`).
     - \`wait\`: always specify \`"for"\` with its matching field — \`{"action":"wait","for":"text","text":"..."}\`, \`{"action":"wait","for":"selector","selector":"..."}\`, \`{"action":"wait","for":"response","urlIncludes":"/api/","status":200}\`, \`{"action":"wait","for":"timeout","ms":500}\`, or \`{"action":"wait","for":"load","state":"networkidle"}\`.
   - New windows opened via \`target="_blank"\` or \`window.open\` from a collaborative tab are automatically adopted as new \`collab:\` tabs and listed in \`[OPENED TABS]\` (\`openedTabs\`); switch to them with \`--tab <newKey>\` and close with \`browser close --tab <newKey>\`.
4. **Handle native \`alert\` / \`confirm\` / \`prompt\` dialogs**:
   - Native JS dialogs are preserved (never auto-dismissed). When an action triggers one, the command returns immediately with \`[PENDING DIALOG]\` (\`pendingDialog\`).
   - Respond with \`browser dialog accept [text]\` (or \`--text <str>\` for \`prompt\`), \`browser dialog dismiss\`, or an inline \`{"action":"dialog",...}\` step inside \`run\`.
5. **Diagnose and capture screenshots**:
   - \`browser console\` and \`browser network\` default to \`--since-open\` (the current navigation window) so stale logs from earlier pages do not drown out fresh issues. Pass \`--all-navigations\` or \`--since-action <seq>\` when needed.
   - \`browser screenshot [--full-page] [--out <path>]\` captures the rendered page and prints a local readable absolute path (including cross-host captures downloaded automatically to a local temp directory). For mobile layout checks, open with \`--device phone\` first.
6. **Complex escape hatch & batch regression (\`run-code\`)**:
   - For multi-page/multi-screenshot regression checks, canvas interactions, multi-step drag-and-drop, or unfamiliar admin consoles where standard steps are insufficient, batch them in a single \`browser run-code --code '<js>'\` (or \`--file <path|->\`), optionally with \`--settle-ms <ms>\` (default \`1500\`; pass \`run-code --settle-ms 0\` to skip trailing settle wait after explicit waits or screenshots), \`--timeout-ms <ms>\` (default \`15000\`, up to \`120000\`), and \`--no-snapshot\` to skip the trailing accessibility snapshot while keeping settle and error diagnostics (\`[ERRORS DETECTED]\`).
   - \`run-code\` exposes an allowlisted Playwright \`(page, signal)\` sandbox: \`page.goto/reload/screenshot(opts?)/setViewport("phone"|"desktop"|"auto"|{width,height})/evaluate/locator/getBy*/frameLocator/mouse/keyboard/waitForSelector/waitForFunction/waitForTimeout/waitForLoadState/waitForURL\`, and \`locator.click/dblclick/dragTo(target, opts?)/fill/press/hover/check/selectOption/or/and/all/allInnerTexts/allTextContents/waitFor/count/innerText/textContent/inputValue/getAttribute/isVisible/boundingBox/evaluate\`. Inside \`run-code\`, \`page.screenshot({ path | out })\` (with optional \`fullPage: true\`) saves named screenshots directly to local disk without a separate \`browser screenshot\` call. Interactive actions and read/state calls default to a 6s fast-fail timeout unless \`{ timeout }\` is explicitly passed; navigations and explicit waits retain longer timeouts. Cross-tab access (\`context.pages()\`) is disallowed.

## When the User Must Act

- **Stop and hand off to the user** whenever the page requires login without provided credentials, two-factor authentication (2FA), a CAPTCHA or human-verification challenge, a browser-native permission or device-picker prompt, or a payment or irreversible high-impact submission.
- **Call \`browser handoff --reason "<concise reason>" [--tab <key>]\` and end the turn**: this marks the collaborative tab as \`awaiting_user\` and surfaces the reason with a **Take over** button directly in the sidebar browser and chat dock. Never guess credentials or attempt to bypass verification: keep the collaborative tab open (do not close it), do not poll or sleep waiting for the user, and end the turn with one concise sentence explaining what to complete in the sidebar browser.
- **Resume cleanly on the same tab**: once the user finishes and clicks **Hand back** (or replies directly in chat), CodexHost automatically wakes this Thread so you can run \`browser snapshot\` on the existing collaborative tab to inspect the latest page state and refresh \`ref\` handles before continuing without repeating completed steps.

## Mandatory Error & Takeover Rules

- **\`[ERRORS DETECTED]\` (\`observation.hasErrors === true\`)**: Stop and investigate immediately using \`browser console\` / \`browser network\`. Never report a bare success or blindly retry a failing form submit.
- **\`USER_TOOK_OVER\` or \`USER_IN_CONTROL\`**: The user has taken direct control of the shared browser. Stop sending browser actions immediately for this turn and wait for the user — they can either click **Hand back** or simply reply to start the next turn, which automatically releases the takeover lock.
- **\`STALE_AFTER_HANDOFF\`**: After control returns (either via **Hand back** or automatically at the start of the next turn), previous refs are invalidated. Run \`browser snapshot\` to refresh page state and \`ref\` handles before issuing new actions.
- **\`TAB_CLOSED\`**: The bound tab was closed. Never assume another tab is bound; inspect with \`browser tabs\` or open a new tab explicitly.
- **\`SIDEBAR_BROWSER_UNAVAILABLE\`**: No active CodexHost Web or Desktop Shell sidebar browser bridge was found. Inform the user instead of retrying in a loop.
`;

const CURRENT_DIGEST = createHash("sha256").update(CODEXHOST_BROWSER_SKILL).digest("hex");

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function managedVersion(value: string): number | null {
  const match = /^version:\s*(\d+)\s*$/mu.exec(value);
  return match ? Number(match[1]) : null;
}

async function readOptional(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporaryPath = path.join(path.dirname(filePath), `.SKILL.md.${randomUUID()}.tmp`);
  const handle = await open(temporaryPath, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporaryPath, filePath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

export type SidebarBrowserSkillInstallStatus = "installed" | "updated" | "current" | "conflict";

export interface SidebarBrowserSkillInstallResult {
  readonly path: string;
  readonly status: SidebarBrowserSkillInstallStatus;
  readonly version: number | null;
  readonly digest: string | null;
}

/**
 * Resolve the host-private Skill file path under `<codexhostDataDir>/skills/codexhost-browser/SKILL.md`.
 * Never uses global `~/.agents/skills/` or `~/.claude/skills/`.
 */
export function sidebarBrowserSkillPath(
  input: {
    dataDirectory?: string | undefined;
    environment?: NodeJS.ProcessEnv | undefined;
    platform?: NodeJS.Platform | undefined;
  } = {},
): string {
  const platform = input.platform ?? process.platform;
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const baseDir =
    input.dataDirectory !== undefined
      ? pathImpl.normalize(input.dataDirectory)
      : input.platform !== undefined
        ? pathImpl.normalize(
            input.environment?.CODEXHOST_DATA_DIR
              ? pathImpl.resolve(input.environment.CODEXHOST_DATA_DIR)
              : codexhostDataDirectory(input.environment ?? process.env),
          )
        : codexhostDataDirectory(input.environment ?? process.env);
  return pathImpl.join(baseDir, "skills", SIDEBAR_BROWSER_SKILL_NAME, "SKILL.md");
}

/**
 * Install or update the host-private `codexhost-browser` Skill strictly under
 * `<codexhostDataDir>/skills/codexhost-browser/SKILL.md`.
 */
export async function installSidebarBrowserSkill(
  input: {
    dataDirectory?: string | undefined;
    environment?: NodeJS.ProcessEnv | undefined;
    previousManagedDigests?: readonly string[] | undefined;
  } = {},
): Promise<SidebarBrowserSkillInstallResult> {
  const destination = sidebarBrowserSkillPath({
    dataDirectory: input.dataDirectory,
    environment: input.environment,
  });
  const knownDigests = new Set([
    CURRENT_DIGEST,
    ...PREVIOUS_MANAGED_DIGESTS,
    ...(input.previousManagedDigests ?? []),
  ]);
  const current = await readOptional(destination);
  if (current === CODEXHOST_BROWSER_SKILL) {
    return {
      path: destination,
      status: "current",
      version: SKILL_VERSION,
      digest: CURRENT_DIGEST,
    };
  }
  let status: SidebarBrowserSkillInstallStatus;
  if (current !== null) {
    const currentDigest = digest(current);
    const version = managedVersion(current);
    if (!knownDigests.has(currentDigest)) {
      return {
        path: destination,
        status: "conflict",
        version,
        digest: currentDigest,
      };
    }
    await atomicWrite(destination, CODEXHOST_BROWSER_SKILL);
    status = "updated";
  } else {
    await atomicWrite(destination, CODEXHOST_BROWSER_SKILL);
    status = "installed";
  }
  const source = await readFile(destination, "utf8");
  const metadata = await stat(destination);
  if (!metadata.isFile() || source !== CODEXHOST_BROWSER_SKILL) {
    throw new Error(`Sidebar browser Skill verification failed: ${destination}`);
  }
  return {
    path: destination,
    status,
    version: SKILL_VERSION,
    digest: CURRENT_DIGEST,
  };
}
