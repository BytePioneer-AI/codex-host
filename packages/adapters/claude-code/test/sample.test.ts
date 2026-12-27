import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";

import type { HarnessModelCatalog } from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";

import { pickLightweightClaudeModel, sampleClaude } from "../src/sample.js";

function fakeQuery(
  messages: readonly unknown[],
  capture?: (params: { prompt: unknown; options?: Record<string, unknown> }) => void,
  wait?: Promise<void>,
) {
  return ((params: { prompt: unknown; options?: Record<string, unknown> }) => {
    capture?.(params);
    let closed = false;
    return {
      close: () => {
        closed = true;
      },
      async *[Symbol.asyncIterator]() {
        if (wait) await wait;
        for (const message of messages) {
          if (closed) return;
          yield message;
        }
      },
    };
  }) as unknown as NonNullable<Parameters<typeof sampleClaude>[0]["queryFactory"]>;
}

describe("pickLightweightClaudeModel", () => {
  const catalog = (ids: string[]) =>
    ({
      models: ids.map((id) => ({
        ref: { id },
        label: id,
        supportedThinkingOptionIds: ["off", "auto"],
      })),
      defaultModel: { id: "default" },
      thinkingOptions: [
        { id: "off", label: "Off" },
        { id: "auto", label: "Auto" },
      ],
      defaultThinkingOptionId: "auto",
    }) as unknown as HarnessModelCatalog;

  it("prefers haiku over other lightweight tiers and skips default", () => {
    expect(
      pickLightweightClaudeModel(
        catalog(["default", "claude-sonnet-4", "gpt-mini", "claude-haiku-4"]),
      ),
    ).toBe("claude-haiku-4");
    expect(pickLightweightClaudeModel(catalog(["default", "gemini-flash", "custom-mini"]))).toBe(
      "custom-mini",
    );
    expect(pickLightweightClaudeModel(catalog(["default", "claude-opus-4"]))).toBeUndefined();
    expect(pickLightweightClaudeModel(undefined)).toBeUndefined();
  });
});

describe("sampleClaude", () => {
  it("runs a single tool-free non-persisted turn and cleans up its temp directory", async () => {
    let captured: { prompt: unknown; options?: Record<string, unknown> } | undefined;
    const controller = new AbortController();
    const answer = await sampleClaude({
      request: {
        instructions: "Return JSON title",
        input: 'First user message (data): "Fix bug"',
        signal: controller.signal,
      },
      command: process.execPath,
      environment: { ...process.env },
      closeTimeoutMs: 500,
      model: "claude-haiku-4",
      queryFactory: fakeQuery(
        [
          {
            type: "assistant",
            message: { content: [{ type: "text", text: '{"title":"Fix bug"}' }] },
          },
          {
            type: "result",
            subtype: "success",
            is_error: false,
            result: '{"title":"Fix bug"}',
          },
        ],
        (params) => {
          captured = params;
        },
      ),
    });

    expect(answer).toBe('{"title":"Fix bug"}');
    expect(captured?.prompt).toBe('First user message (data): "Fix bug"');
    const options = captured?.options ?? {};
    expect(options.persistSession).toBe(false);
    expect(options.tools).toEqual([]);
    expect(options.strictMcpConfig).toBe(true);
    expect(options.mcpServers).toEqual({});
    expect(options.maxTurns).toBe(1);
    expect(options.thinking).toEqual({ type: "disabled" });
    expect(options.settingSources).toEqual(["user"]);
    expect(options.systemPrompt).toBe("Return JSON title");
    expect(options.model).toBe("claude-haiku-4");
    const cwd = String(options.cwd);
    expect(path.basename(cwd)).toMatch(/^codexhost-claude-sample-/u);
    expect(existsSync(cwd)).toBe(false);
    const deny = await (
      options.canUseTool as (t: string, i: unknown, o: { toolUseID: string }) => Promise<unknown>
    )("Bash", {}, { toolUseID: "tool-1" });
    expect(deny).toMatchObject({ behavior: "deny", toolUseID: "tool-1" });
    // Ensure we don't leave stray dirs if anything was created.
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  });

  it("omits model when unspecified and rejects on error results while cleaning up cwd", async () => {
    let cwd = "";
    let seenModel: unknown = "sentinel";
    const controller = new AbortController();
    await expect(
      sampleClaude({
        request: {
          instructions: "Return JSON title",
          input: "hello",
          signal: controller.signal,
        },
        command: process.execPath,
        environment: { ...process.env },
        closeTimeoutMs: 500,
        queryFactory: fakeQuery(
          [{ type: "result", subtype: "error_during_execution", is_error: true }],
          (params) => {
            cwd = String(params.options?.cwd ?? "");
            seenModel = params.options?.model;
          },
        ),
      }),
    ).rejects.toThrow(/did not complete/u);
    expect(seenModel).toBeUndefined();
    expect(cwd).not.toBe("");
    expect(existsSync(cwd)).toBe(false);
  });

  it("aborts promptly and cleans up cwd when request signal aborts", async () => {
    let cwd = "";
    const gate = Promise.withResolvers<void>();
    const controller = new AbortController();
    const pending = sampleClaude({
      request: {
        instructions: "Return JSON title",
        input: "hello",
        signal: controller.signal,
      },
      command: process.execPath,
      environment: { ...process.env },
      closeTimeoutMs: 500,
      queryFactory: fakeQuery(
        [{ type: "result", subtype: "success", is_error: false, result: '{"title":"Late"}' }],
        (params) => {
          cwd = String(params.options?.cwd ?? "");
          const abortController = params.options?.abortController as AbortController | undefined;
          abortController?.signal.addEventListener("abort", () => gate.resolve(), { once: true });
        },
        gate.promise,
      ),
    });
    await vi.waitFor(() => expect(cwd).not.toBe(""));
    controller.abort(new Error("timeout"));
    await expect(pending).rejects.toThrow(/timeout/u);
    expect(existsSync(cwd)).toBe(false);
  });
});
