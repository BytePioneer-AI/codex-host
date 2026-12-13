import { describe, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { RemoteMock, ok } from "@deepseek-ai/dsh-remote-mock";
import type {
  InvocationDescriptor,
  TypertRemoteContribution,
} from "@deepseek-ai/dsh-typert-protocol";

// Browser exports resolve to loader bundles in Node; map them to workspace TS sources.
vi.mock("@deepseek-ai/dsh-api-gateway/client", () => import("../../gateway/src/client/index.ts"));
vi.mock(
  "@deepseek-ai/dsh-client-connection/client",
  () => import("../../../client/connection/src/client/index.ts"),
);
import { apply as applyGateway } from "../../gateway/src/client/index.ts";
import { installConnection } from "../../../client/connection/src/client/index.ts";
import { apply as applyTypert } from "../../../typert/registry/src/client/index.ts";
import { apply as applyRemotes } from "../src/client/index.ts";
import {
  EAGER_CLIENT_REMOTE_CONTRIBUTIONS,
  decodeWorkspaceFileBytes,
} from "../src/client/descriptors.ts";
import { apply as applyTerminalController } from "../../terminal-controller/src/client/index.ts";
import { TERMINAL_CLIENT_REMOTE } from "../../terminal-controller/src/client/remote-descriptor.ts";
import { apply as applyWorkspaceFiles } from "../../workspace-files/src/client/index.ts";
import {
  OFFICE_TO_PDF_CLIENT_REMOTE,
  decodeRenderedDocumentBytes,
} from "../../workspace-files/src/client/office-to-pdf-descriptor.ts";
import userQuestionsGenerated from "../../../interaction/user-questions/generated/remote.js";
import commandsGenerated from "../../../interaction/commands/generated/remote.js";
import settingsControllerGenerated from "../../settings-controller/generated/remote.js";
import officeToPdfGenerated from "../../../document/office-to-pdf/generated/remote.js";
import llmGenerated from "../../../llm/llm/generated/remote.js";
import permissionPresetsGenerated from "../../../interaction/permission-presets/generated/remote.js";
import fileUploadsGenerated from "../../../client/file-upload/generated/remote.js";
import subagentsGenerated from "../../../subagent/subagent/generated/remote.js";
import sessionGenerated from "../../session-controller/generated/remote.js";
import workspaceGenerated from "../../workspace-controller/generated/remote.js";
import terminalGenerated from "../../terminal-controller/generated/remote.js";
import workspaceFilesGenerated from "../../workspace-files/generated/remote.js";

function normalizeDescriptor(descriptor: InvocationDescriptor) {
  return {
    id: descriptor.id,
    service: descriptor.service,
    namespace: descriptor.namespace,
    method: descriptor.method,
    implementation: descriptor.implementation,
    mode: descriptor.mode,
    invocationKind: descriptor.invocation.kind,
    scope: descriptor.scope,
    cancellation: descriptor.cancellation,
    hasUplink: descriptor.uplink !== undefined,
    hasDecode: descriptor.result.mode === "strict" && descriptor.result.decode !== undefined,
    parameters: descriptor.parameters.map((parameter) => ({
      name: parameter.name,
      wire: parameter.wire,
      source: parameter.source,
      lookup: parameter.lookup,
      acceptsUndefined: parameter.acceptsUndefined,
      codecMode: parameter.codec.mode,
    })),
  };
}

describe("lightweight browser Remote descriptors", () => {
  it("matches all 12 generated remote.js routing descriptors 1-for-1", () => {
    const generatedAll: readonly TypertRemoteContribution[] = [
      commandsGenerated,
      settingsControllerGenerated,
      llmGenerated,
      fileUploadsGenerated,
      permissionPresetsGenerated,
      subagentsGenerated,
      sessionGenerated,
      workspaceGenerated,
      workspaceFilesGenerated,
      userQuestionsGenerated,
      terminalGenerated,
      officeToPdfGenerated,
    ];
    const lightweightAll: readonly TypertRemoteContribution[] = [
      ...EAGER_CLIENT_REMOTE_CONTRIBUTIONS,
      TERMINAL_CLIENT_REMOTE,
      OFFICE_TO_PDF_CLIENT_REMOTE,
    ];

    expect(lightweightAll.map((item) => item.package)).toEqual(
      generatedAll.map((item) => item.package),
    );
    for (let index = 0; index < generatedAll.length; index += 1) {
      const expected = generatedAll[index]!;
      const actual = lightweightAll[index]!;
      expect(actual.descriptors.map(normalizeDescriptor)).toEqual(
        expected.descriptors.map(normalizeDescriptor),
      );
    }
  });

  it("matches generated Zod binary decoders for workspaceFiles/readBytes and officeToPdf/render", () => {
    const readBytesSchema = workspaceFilesGenerated.descriptors.find(
      (item) => item.method === "readBytes",
    )!.result;
    const renderSchema = officeToPdfGenerated.descriptors.find(
      (item) => item.method === "render",
    )!.result;
    if (readBytesSchema.mode !== "strict" || renderSchema.mode !== "strict") {
      throw new Error("expected strict binary codecs");
    }

    const validFile = {
      offset: 0,
      data: new Uint8Array([1, 2, 3]),
      eof: true,
      absolutePath: "/tmp/a.bin",
      version: "v1",
      bytes: 3,
      extraIgnored: "drop-me",
    };
    expect(decodeWorkspaceFileBytes(validFile)).toEqual(readBytesSchema.decode!(validFile));

    const validFileWithoutBytes = {
      offset: 0,
      data: new Uint8Array([4]),
      eof: false,
      absolutePath: "/tmp/b.bin",
      version: "v2",
    };
    expect(decodeWorkspaceFileBytes(validFileWithoutBytes)).toEqual(
      readBytesSchema.decode!(validFileWithoutBytes),
    );

    for (const invalid of [
      null,
      [],
      { ...validFile, data: [1, 2, 3] },
      { ...validFile, offset: Number.NaN },
      { ...validFile, bytes: Number.POSITIVE_INFINITY },
      { ...validFile, eof: "yes" },
    ]) {
      expect(() => decodeWorkspaceFileBytes(invalid)).toThrow();
      expect(() => readBytesSchema.decode!(invalid)).toThrow();
    }

    const validPdf = {
      missingFonts: ["NotoSans"],
      generation: "gen-1",
      offset: 0,
      data: new Uint8Array([37, 80, 68, 70]),
      eof: true,
      absolutePath: "/tmp/doc.docx",
      version: "v3",
      bytes: 4,
      extraIgnored: true,
    };
    expect(decodeRenderedDocumentBytes(validPdf)).toEqual(renderSchema.decode!(validPdf));

    for (const invalid of [
      null,
      { ...validPdf, missingFonts: [123] },
      { ...validPdf, generation: 42 },
      { ...validPdf, data: "not-bytes" },
      { ...validPdf, offset: Number.NEGATIVE_INFINITY },
    ]) {
      expect(() => decodeRenderedDocumentBytes(invalid)).toThrow();
      expect(() => renderSchema.decode!(invalid)).toThrow();
    }
  });

  it("mounts eager and deferred lightweight descriptors on ClientRemoteService and routes RPCs", async () => {
    const readBytesPayload = {
      offset: 0,
      data: new Uint8Array([9, 8, 7]),
      eof: true,
      absolutePath: "/tmp/demo.bin",
      version: "v1",
    };
    const renderPayload = {
      missingFonts: [],
      generation: "gen-1",
      offset: 0,
      data: new Uint8Array([37, 80, 68, 70]),
      eof: true,
      absolutePath: "/tmp/demo.docx",
      version: "v1",
    };
    const carrier = RemoteMock.create().load({
      unary: {
        "permissionPresets/catalog": ok({ presets: [] }),
        "workspaceFiles/readBytes": ok(readBytesPayload),
        "terminal/list": ok([]),
        "officeToPdf/generation": ok("gen-1"),
        "officeToPdf/render": ok(renderPayload),
      },
    });
    const ctx = new Context();
    ctx.provide("resources" as never, { register: () => () => {} });
    applyTypert(ctx);
    installConnection(ctx, { transport: { rpc: carrier.rpc } });
    applyGateway(ctx);

    const disposeEager = await applyRemotes(ctx);
    try {
      expect(ctx.get("remote.terminal" as never)).toBeUndefined();
      expect(ctx.get("remote.officeToPdf" as never)).toBeUndefined();
      expect(ctx.get("remote.workspaceFiles" as never)).toBeDefined();
      expect(ctx.get("remote.subagents" as never)).toBeDefined();

      const presets = await ctx.remote.permissionPresets.catalog();
      expect(presets).toEqual({ ok: true, value: { presets: [] } });

      const fileBytes = await ctx.remote.workspaceFiles.readBytes("s1" as never, "demo.bin", {});
      expect(fileBytes).toEqual({ ok: true, value: readBytesPayload });

      // Deferred plugins mount terminal and officeToPdf on demand.
      await applyTerminalController(ctx);
      await applyWorkspaceFiles(ctx);

      expect(ctx.get("remote.terminal" as never)).toBeDefined();
      expect(ctx.get("remote.officeToPdf" as never)).toBeDefined();
      expect(ctx.get("webTerminals" as never)).toBeDefined();

      const terminals = await ctx.remote.terminal.list("s1" as never);
      expect(terminals).toEqual({ ok: true, value: [] });
      const gen = await ctx.remote.officeToPdf.generation();
      expect(gen).toEqual({ ok: true, value: "gen-1" });
      const rendered = await ctx.remote.officeToPdf.render(
        "s1" as never,
        "demo.docx",
        "foreground",
      );
      expect(rendered).toEqual({ ok: true, value: renderPayload });
    } finally {
      await disposeEager();
      await ctx.fiber.dispose();
    }
  });
});
