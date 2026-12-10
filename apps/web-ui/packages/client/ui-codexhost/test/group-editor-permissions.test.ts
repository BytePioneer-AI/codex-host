import { describe, expect, it } from "vitest";
import {
  harnessPermissionModeIdSchema,
  type HarnessPermissionMode,
} from "@codexhost/shared-contracts";
import {
  effectivePermissionModeId,
  findHighestPermissionModeId,
  isDangerousPermissionMode,
  reconcileDefaultHighestPermissionModes,
  type GroupEditorPermissionDraft,
  type GroupEditorPermissionModes,
} from "../src/client/groups/group-editor-permissions.ts";

const modeId = (value: string) => harnessPermissionModeIdSchema.parse(value);

const codexModes: readonly HarnessPermissionMode[] = [
  { id: modeId(":workspace"), label: "Workspace write" },
  { id: modeId(":read-only"), label: "Read only" },
  { id: modeId(":danger-full-access"), label: "Full access", dangerous: true },
];

const safeOnlyModes: readonly HarnessPermissionMode[] = [
  { id: modeId("read-only"), label: "Read only" },
  { id: modeId("workspace-write"), label: "Workspace write" },
];

describe("isDangerousPermissionMode & findHighestPermissionModeId", () => {
  it("returns the first dangerous mode id when present", () => {
    expect(findHighestPermissionModeId(codexModes)).toBe(":danger-full-access");
  });

  it("recognizes legacy Codex and DeepSeek full-access ids when an older Host omits dangerous", () => {
    const legacyCodexModes: readonly HarnessPermissionMode[] = [
      { id: modeId(":read-only"), label: "Read only" },
      { id: modeId(":workspace"), label: "Workspace write" },
      { id: modeId(":danger-full-access"), label: "Full access" },
    ];
    const legacyDeepSeekModes: readonly HarnessPermissionMode[] = [
      { id: modeId("workspace-write"), label: "Workspace write" },
      { id: modeId("danger-full-access"), label: "Full access (dangerous)" },
    ];
    expect(findHighestPermissionModeId(legacyCodexModes)).toBe(":danger-full-access");
    expect(findHighestPermissionModeId(legacyDeepSeekModes)).toBe("danger-full-access");
    expect(isDangerousPermissionMode(legacyCodexModes[2])).toBe(true);
    expect(isDangerousPermissionMode(legacyDeepSeekModes[1])).toBe(true);
    expect(
      isDangerousPermissionMode({
        id: modeId(":danger-full-access"),
        label: "Full access",
        dangerous: false,
      }),
    ).toBe(false);
  });

  it("returns undefined when modes are missing, failed, empty, or have no dangerous option", () => {
    expect(findHighestPermissionModeId(undefined)).toBeUndefined();
    expect(findHighestPermissionModeId(null)).toBeUndefined();
    expect(findHighestPermissionModeId([])).toBeUndefined();
    expect(findHighestPermissionModeId(safeOnlyModes)).toBeUndefined();
  });
});

describe("reconcileDefaultHighestPermissionModes", () => {
  it("fills highest permission once async modes arrive and keeps reference when already applied", () => {
    const initial: GroupEditorPermissionDraft[] = [
      { kind: "harness", harnessId: "codex" },
      { kind: "role", harnessId: "claude-code" },
      { kind: "role", harnessId: "pi" },
      { kind: "existing", harnessId: "codex" },
    ];

    const loadingMap = new Map<string, GroupEditorPermissionModes>();
    expect(reconcileDefaultHighestPermissionModes(initial, loadingMap)).toBe(initial);

    const claudeModes: readonly HarnessPermissionMode[] = [
      { id: modeId("default"), label: "Default" },
      { id: modeId("bypassPermissions"), label: "Bypass permissions", dangerous: true },
    ];
    const loadedMap = new Map<string, GroupEditorPermissionModes>([
      ["codex", codexModes],
      ["claude-code", claudeModes],
      ["pi", []],
    ]);

    const reconciled = reconcileDefaultHighestPermissionModes(initial, loadedMap);
    expect(reconciled).toEqual([
      { kind: "harness", harnessId: "codex", permissionModeId: ":danger-full-access" },
      { kind: "role", harnessId: "claude-code", permissionModeId: "bypassPermissions" },
      { kind: "role", harnessId: "pi" },
      { kind: "existing", harnessId: "codex" },
    ]);

    // Stable reference on subsequent passes with unchanged modes.
    expect(reconcileDefaultHighestPermissionModes(reconciled, loadedMap)).toBe(reconciled);
  });

  it("never overwrites explicit user changes, including switching back to default permissions", () => {
    const drafts: GroupEditorPermissionDraft[] = [
      {
        kind: "harness",
        harnessId: "codex",
        permissionModeId: undefined,
        permissionTouched: true,
      },
      {
        kind: "role",
        harnessId: "codex",
        permissionModeId: modeId(":workspace"),
        permissionTouched: true,
      },
    ];
    const loadedMap = new Map<string, GroupEditorPermissionModes>([["codex", codexModes]]);

    expect(reconcileDefaultHighestPermissionModes(drafts, loadedMap)).toBe(drafts);
  });

  it("keeps a Role's local default instead of the highest mode until the user picks one", () => {
    const roleDraft: GroupEditorPermissionDraft = {
      kind: "role",
      harnessId: "codex",
      rolePermissionModeId: modeId(":read-only"),
    };
    const drafts = [roleDraft];
    const loadedMap = new Map<string, GroupEditorPermissionModes>([["codex", codexModes]]);

    expect(reconcileDefaultHighestPermissionModes(drafts, loadedMap)).toBe(drafts);
    expect(effectivePermissionModeId(roleDraft)).toBe(":read-only");
    expect(
      effectivePermissionModeId({ ...roleDraft, permissionModeId: modeId(":workspace") }),
    ).toBe(":workspace");
  });

  it("skips harnesses without dangerous modes and clears stale auto-filled values on workspace change", () => {
    const drafts: GroupEditorPermissionDraft[] = [
      {
        kind: "harness",
        harnessId: "codex",
        permissionModeId: modeId(":danger-full-access"),
      },
      {
        kind: "role",
        harnessId: "safe-harness",
      },
    ];
    const restrictedMap = new Map<string, GroupEditorPermissionModes>([
      ["codex", safeOnlyModes],
      ["safe-harness", safeOnlyModes],
    ]);

    expect(reconcileDefaultHighestPermissionModes(drafts, restrictedMap)).toEqual([
      { kind: "harness", harnessId: "codex", permissionModeId: undefined },
      { kind: "role", harnessId: "safe-harness" },
    ]);
  });

  it("does not clear auto-filled permissions when a harness inspection fails or is pending", () => {
    const drafts: GroupEditorPermissionDraft[] = [
      {
        kind: "harness",
        harnessId: "codex",
        permissionModeId: modeId(":danger-full-access"),
      },
    ];
    const failedMap = new Map<string, GroupEditorPermissionModes>([["codex", null]]);

    expect(reconcileDefaultHighestPermissionModes(drafts, failedMap)).toBe(drafts);
  });
});
