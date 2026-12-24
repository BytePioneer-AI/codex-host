import { resolve } from "node:path";

import { build } from "esbuild";
import { describe, expect, it } from "vitest";

describe("shared-contracts browser bundle", () => {
  it("bundles representative public runtime contracts for a browser target", async () => {
    const result = await build({
      bundle: true,
      format: "esm",
      logLevel: "silent",
      metafile: true,
      platform: "browser",
      target: "es2024",
      write: false,
      stdin: {
        contents: [
          'import { codexhostErrorSchema, deepSeekModernSessionImportParamsSchema, deepSeekModernSessionListResultSchema, harnessCommandDescriptorSchema, harnessInspectionSchema, harnessSessionImportCandidateSchema, harnessThinkingOptionSchema, hostThreadIdSchema, jsonRpcEnvelopeSchema, nativeSessionRefSchema, threadModelSelectParamsSchema, threadThinkingSelectParamsSchema } from "@codexhost/shared-contracts";',
          "export const schemas = { codexhostErrorSchema, deepSeekModernSessionImportParamsSchema, deepSeekModernSessionListResultSchema, harnessCommandDescriptorSchema, harnessInspectionSchema, harnessSessionImportCandidateSchema, harnessThinkingOptionSchema, hostThreadIdSchema, jsonRpcEnvelopeSchema, nativeSessionRefSchema, threadModelSelectParamsSchema, threadThinkingSelectParamsSchema };",
          'export { decodeHarnessPluginRoute, encodeHarnessPluginRoute, harnessPluginManifestSchema, harnessPluginListResultSchema } from "@codexhost/shared-contracts";',
          'export { decodeSidebarBrowserFrameHeader, encodeSidebarBrowserFrameHeader, parseSidebarBrowserClientMessage } from "@codexhost/shared-contracts/sidebar-browser";',
        ].join("\n"),
        loader: "ts",
        resolveDir: resolve(import.meta.dirname, "../../.."),
        sourcefile: "shared-contracts-browser-smoke.ts",
      },
    });

    expect(result.outputFiles).toHaveLength(1);
    expect(result.outputFiles[0]?.text.length).toBeGreaterThan(0);

    for (const inputPath of Object.keys(result.metafile.inputs)) {
      expect(inputPath).not.toMatch(/(^|[/\\])node:/u);
      expect(inputPath).not.toMatch(/electron|codex-sdk|claude-agent-sdk|pi-coding-agent/iu);
    }
  });

  it("bundles every pure subpath export without pulling in zod", async () => {
    const result = await build({
      bundle: true,
      format: "esm",
      logLevel: "silent",
      metafile: true,
      platform: "browser",
      target: "es2024",
      treeShaking: true,
      write: false,
      stdin: {
        contents: [
          'export { WEB_ACTIVE_TURN_PROJECTION, WEB_FOLLOW_PROJECTION_KEYS, WEB_HANDOFF_PROJECTION, webToolOutputPreviews, localizeHarnessText, formatAccountCreditsCompactCountdown, formatAccountBalance, formatAccountBalanceAmount, rankHostExtensionCatalogEntries } from "@codexhost/shared-contracts/constants";',
          'export { composeAnnotatedMessage, parseAnnotatedMessage, splitAnnotatedMessage, responseAnnotationsOf, responseAnnotationIndex } from "@codexhost/shared-contracts/annotations";',
          'export { formatDelegationMentionLink, stripDelegationMentions, parseDelegationMentionFooter, stripDelegationMentionFooter, restoreDelegationMentionCarriers, harnessCommandReferences, roleDelegationMentionPath } from "@codexhost/shared-contracts/mentions";',
          'export { formatSkillReference, skillReferences, SKILL_REFERENCE_SOURCE } from "@codexhost/shared-contracts/skill-reference";',
          'export { BUILTIN_ROLE_AVATAR_IDS, ROLES_LIST_METHOD, materializedCatalogAvatar } from "@codexhost/shared-contracts/roles";',
          'export { REMOTE_PEER_COLORS, resolveRemotePeerColor, peerIdFromRemoteHostId, formatRemotePeerVersion, RELAY_MIGRATE_TO_V2_METHOD, RELAY_MIGRATION_PROGRESS_EVENT, RELAY_V2_READY_EVENT } from "@codexhost/shared-contracts/remote-peers";',
          'export { parseGroupContextMessage, splitGroupMentionSegments, GROUPS_LIST_METHOD } from "@codexhost/shared-contracts/group-chat";',
          'export { parseSidebarBrowserClientMessage, parseSidebarBrowserControlState, encodeSidebarBrowserFrameHeader, decodeSidebarBrowserFrameHeader } from "@codexhost/shared-contracts/sidebar-browser";',
          'export { WORKSPACE_FILES_CONTRACT_VERSION, WORKSPACE_FILES_RPC_METHODS, isWorkspaceFilesRpcMethod, isUnsupportedWorkspaceFilesRpcError, workspaceFilesErrorReasonOf } from "@codexhost/shared-contracts/workspace-files";',
        ].join("\n"),
        loader: "ts",
        resolveDir: resolve(import.meta.dirname, "../../.."),
        sourcefile: "shared-contracts-pure-subpaths-smoke.ts",
      },
    });

    expect(result.outputFiles).toHaveLength(1);
    expect(result.outputFiles[0]?.text.length).toBeGreaterThan(0);

    for (const inputPath of Object.keys(result.metafile.inputs)) {
      expect(inputPath).not.toMatch(/(^|[/\\])node:/u);
      expect(inputPath).not.toMatch(/(^|[/\\])zod([/\\]|$)/u);
    }
  });

  it("tree-shakes zod when importing pure helpers from the root entry", async () => {
    const result = await build({
      bundle: true,
      format: "esm",
      logLevel: "silent",
      metafile: true,
      platform: "browser",
      target: "es2024",
      treeShaking: true,
      write: false,
      stdin: {
        contents: [
          'export { WEB_ACTIVE_TURN_PROJECTION, webToolOutputPreviews, resolveRemotePeerColor, parseAnnotatedMessage, stripDelegationMentions, parseGroupContextMessage, BUILTIN_ROLE_AVATAR_IDS, formatAccountCreditsCompactCountdown } from "@codexhost/shared-contracts";',
        ].join("\n"),
        loader: "ts",
        resolveDir: resolve(import.meta.dirname, "../../.."),
        sourcefile: "shared-contracts-root-treeshake-smoke.ts",
      },
    });

    expect(result.outputFiles).toHaveLength(1);
    const output = Object.values(result.metafile.outputs)[0];
    expect(output).toBeDefined();
    for (const inputPath of Object.keys(output!.inputs)) {
      expect(inputPath).not.toMatch(/(^|[/\\])zod([/\\]|$)/u);
    }
  });
});
