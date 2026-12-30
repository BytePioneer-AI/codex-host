import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import { MappingStore } from "@codexhost/mapping-store";

import { runDelegationCli } from "../src/delegation-cli.js";
import { startDelegationControlServer } from "../src/delegation-control-server.js";
import {
  DELEGATION_RUNTIME_ENDPOINT_ENV,
  DELEGATION_RUNTIME_TOKEN_ENV,
  DELEGATION_THREAD_ID_ENV,
  type DelegationControlApi,
} from "../src/delegation-types.js";
import {
  UI_CARDS_CLI_WAIT,
  UI_CARDS_CLI_WITHDRAW,
  routeUiCardsGetRequest,
  routeUiCardsPostRequest,
} from "../src/ui-cards-control-routes.js";
import { UiCardsService } from "../src/ui-cards-service.js";
import {
  CODEXHOST_UI_SKILL,
  UI_CARDS_SKILL_VERSION,
  ensureUiCardsSkill,
  uiCardsSkillPath,
} from "../src/ui-cards-skill.js";

const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-ui-cards-cli-"));
  tempDirs.push(dir);
  return dir;
}

function captureStream(): { stream: Writable; text: () => string } {
  const chunks: Buffer[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
  });
  return { stream, text: () => Buffer.concat(chunks).toString("utf8") };
}

function makeStdin(content: string): Readable & { isTTY: boolean } {
  const stream = Readable.from([content]) as Readable & { isTTY: boolean };
  stream.isTTY = false;
  return stream;
}

function stubDelegationApi(uiCards: UiCardsService): DelegationControlApi {
  const unsupported = () => Promise.reject(new Error("unused in ui-cards CLI test"));
  return {
    uiCards,
    listHarnesses: unsupported,
    inspect: unsupported,
    start: unsupported,
    send: unsupported,
    cancel: unsupported,
    read: unsupported,
    wait: unsupported,
    answer: unsupported,
    list: unsupported,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("codexhost ui CLI and control routes", () => {
  it("allows --help outside a managed session and rejects execution without managed session env", async () => {
    const helpOut = captureStream();
    const helpErr = captureStream();
    const helpCode = await runDelegationCli({
      arguments: ["ui", "--help"],
      environment: {},
      output: helpOut.stream,
      diagnosticOutput: helpErr.stream,
    });
    expect(helpCode).toBe(0);
    expect(helpOut.text()).toContain("codexhost ui <decide|render>");
    expect(helpOut.text()).not.toContain("withdraw");
    expect(helpOut.text()).toContain("--mode spec");
    expect(helpOut.text()).toContain("--mode html");

    const renderHelpOut = captureStream();
    const renderHelpErr = captureStream();
    const renderHelpCode = await runDelegationCli({
      arguments: ["ui", "render", "--help"],
      environment: {},
      output: renderHelpOut.stream,
      diagnosticOutput: renderHelpErr.stream,
    });
    expect(renderHelpCode).toBe(0);
    expect(renderHelpOut.text()).toContain("--mode spec");
    expect(renderHelpOut.text()).toContain("--mode html");

    // Missing CODEXHOST_THREAD_ID
    const errOut1 = captureStream();
    const errDiag1 = captureStream();
    const code1 = await runDelegationCli({
      arguments: ["ui", "decide", "--file", "-"],
      environment: {
        [DELEGATION_RUNTIME_ENDPOINT_ENV]: "http://127.0.0.1:9",
        [DELEGATION_RUNTIME_TOKEN_ENV]: "secret",
      },
      output: errOut1.stream,
      diagnosticOutput: errDiag1.stream,
    });
    expect(code1).toBe(1);
    expect(errDiag1.text()).toContain("仅限 CodexHost 托管会话内调用");

    // Missing CODEXHOST_RUNTIME_TOKEN
    const errOut2 = captureStream();
    const errDiag2 = captureStream();
    const code2 = await runDelegationCli({
      arguments: ["ui", "decide", "--file", "-"],
      environment: {
        [DELEGATION_RUNTIME_ENDPOINT_ENV]: "http://127.0.0.1:9",
        [DELEGATION_THREAD_ID_ENV]: "thread-1",
      },
      output: errOut2.stream,
      diagnosticOutput: errDiag2.stream,
    });
    expect(code2).toBe(1);
    expect(errDiag2.text()).toContain("仅限 CodexHost 托管会话内调用");

    // `ui withdraw` CLI subcommand is no longer exposed
    const errOut3 = captureStream();
    const errDiag3 = captureStream();
    const code3 = await runDelegationCli({
      arguments: ["ui", "withdraw", "card-123"],
      environment: {
        [DELEGATION_RUNTIME_ENDPOINT_ENV]: "http://127.0.0.1:9",
        [DELEGATION_RUNTIME_TOKEN_ENV]: "secret",
        [DELEGATION_THREAD_ID_ENV]: "thread-1",
      },
      output: errOut3.stream,
      diagnosticOutput: errDiag3.stream,
    });
    expect(code3).toBe(1);
    expect(errDiag3.text()).toContain("Unknown ui command 'withdraw'");
  });

  it("supports decide (--file and stdin), render --mode html, GET /v1/ui-cards/:cardId, and --wait timeout exit 0", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: path.join(dir, "store") });
    await store.initialize();
    const service = new UiCardsService({ store });
    const token = "runtime-secret-token";
    const controlServer = await startDelegationControlServer({
      token,
      api: stubDelegationApi(service),
    });

    const env: NodeJS.ProcessEnv = {
      [DELEGATION_RUNTIME_ENDPOINT_ENV]: controlServer.endpoint,
      [DELEGATION_RUNTIME_TOKEN_ENV]: token,
      [DELEGATION_THREAD_ID_ENV]: "thread-cli-1",
    };

    try {
      // 1. decide --file <path> with real image file
      const imgPath = path.join(dir, "a.png");
      await writeFile(imgPath, TINY_PNG);
      const specPath = path.join(dir, "decide.json");
      await writeFile(
        specPath,
        JSON.stringify({
          title: "Pick button",
          options: [
            { id: "a", label: "Primary", summary: "Solid fill", preview: { image: imgPath } },
            {
              id: "b",
              label: "Ghost",
              summary: "Outline",
              preview: { html: "<button>B</button>" },
            },
          ],
        }),
        "utf8",
      );
      const out1 = captureStream();
      const err1 = captureStream();
      const code1 = await runDelegationCli({
        arguments: ["ui", "decide", "--file", specPath],
        environment: env,
        output: out1.stream,
        diagnosticOutput: err1.stream,
      });
      expect(code1).toBe(0);
      const createdDecide = JSON.parse(out1.text()) as {
        status: string;
        cardId: string;
        card: { payload: { options: Array<{ preview: { kind: string; assetId?: string } }> } };
      };
      expect(createdDecide.status).toBe("pending");
      expect(createdDecide.card.payload.options[0]!.preview.kind).toBe("image");
      expect(createdDecide.card.payload.options[0]!.preview.assetId).toMatch(/^asset-/u);
      expect(out1.text()).not.toContain(imgPath);

      // Verify authenticated GET /v1/ui-cards/:cardId works and unauthenticated is rejected.
      const unauthGet = await fetch(
        `${controlServer.endpoint}/v1/ui-cards/${createdDecide.cardId}?threadId=thread-cli-1`,
      );
      expect(unauthGet.status).toBe(401);
      const noThreadGet = await fetch(
        `${controlServer.endpoint}/v1/ui-cards/${createdDecide.cardId}`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(noThreadGet.status).toBe(400);
      const authGet = await fetch(
        `${controlServer.endpoint}/v1/ui-cards/${createdDecide.cardId}?threadId=thread-cli-1`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(authGet.status).toBe(200);
      expect(await authGet.json()).toMatchObject({ card: { cardId: createdDecide.cardId } });

      // 2. decide --file - (stdin) with --wait 1 timing out -> exit 0 + status: pending_async
      const out2 = captureStream();
      const err2 = captureStream();
      const code2 = await runDelegationCli({
        arguments: ["ui", "decide", "--file", "-", "--wait", "1"],
        environment: env,
        stdin: makeStdin(
          JSON.stringify({
            title: "Stdin wait card",
            options: [
              { id: "1", label: "One", summary: "First", preview: { html: "<p>1</p>" } },
              { id: "2", label: "Two", summary: "Second", preview: { html: "<p>2</p>" } },
            ],
          }),
        ),
        output: out2.stream,
        diagnosticOutput: err2.stream,
      });
      expect(code2).toBe(0);
      const waitTimedOut = JSON.parse(out2.text()) as {
        status: string;
        cardId: string;
        card: { status: string };
      };
      expect(waitTimedOut.status).toBe("pending_async");
      expect(waitTimedOut.card.status).toBe("pending");

      // 3. render --mode html from stdin with raw HTML + --title + --interaction blocking
      const out3 = captureStream();
      const err3 = captureStream();
      const code3 = await runDelegationCli({
        arguments: [
          "ui",
          "render",
          "--mode",
          "html",
          "--title",
          "Slider form",
          "--interaction",
          "blocking",
          "--height",
          "240",
          "--file",
          "-",
          "--format",
          "text",
        ],
        environment: env,
        stdin: makeStdin("<div>interactive html</div>"),
        output: out3.stream,
        diagnosticOutput: err3.stream,
      });
      expect(code3).toBe(0);
      expect(out3.text()).toContain("kind: html");
      expect(out3.text()).toContain("status: pending");
    } finally {
      service.close();
      await controlServer.close();
    }
  });

  it("supports render --mode spec via --file and stdin, CLI flag overrides, --wait sync/timeout, and rejects invalid flags", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: path.join(dir, "store") });
    await store.initialize();
    const service = new UiCardsService({ store });
    const token = "runtime-spec-token";
    const controlServer = await startDelegationControlServer({
      token,
      api: stubDelegationApi(service),
    });

    const env: NodeJS.ProcessEnv = {
      [DELEGATION_RUNTIME_ENDPOINT_ENV]: controlServer.endpoint,
      [DELEGATION_RUNTIME_TOKEN_ENV]: token,
      [DELEGATION_THREAD_ID_ENV]: "thread-spec-cli",
    };

    try {
      // 1. --file <path> omitting kind/title/interactionMode -> filled by CLI flags (default passive)
      const specFile = path.join(dir, "calc.json");
      await writeFile(
        specFile,
        JSON.stringify({
          initialState: { seats: 10 },
          nodes: [
            { type: "slider", stateKey: "seats", label: "Seats", min: 1, max: 100 },
            { type: "metric", label: "Monthly", value: "${{ seats * 15 }}" },
          ],
        }),
        "utf8",
      );
      const out1 = captureStream();
      const err1 = captureStream();
      const code1 = await runDelegationCli({
        arguments: [
          "ui",
          "render",
          "--mode",
          "spec",
          "--file",
          specFile,
          "--title",
          "Seat Calculator",
          "--description",
          "Estimate license cost",
        ],
        environment: env,
        output: out1.stream,
        diagnosticOutput: err1.stream,
      });
      expect(code1).toBe(0);
      const parsed1 = JSON.parse(out1.text()) as {
        status: string;
        cardId: string;
        card: {
          kind: string;
          interactionMode: string;
          payload: { kind: string; title: string; description?: string; interactionMode: string };
        };
      };
      expect(parsed1.status).toBe("pending");
      expect(parsed1.card.kind).toBe("spec");
      expect(parsed1.card.interactionMode).toBe("passive");
      expect(parsed1.card.payload).toMatchObject({
        kind: "spec",
        title: "Seat Calculator",
        description: "Estimate license cost",
        interactionMode: "passive",
      });

      // 2. stdin --file - with explicit CLI flags overriding JSON fields + --wait 1 timeout -> exit 0 pending_async
      const out2 = captureStream();
      const err2 = captureStream();
      const code2 = await runDelegationCli({
        arguments: [
          "ui",
          "render",
          "--mode",
          "spec",
          "--file",
          "-",
          "--title",
          "Overridden Title",
          "--description",
          "Overridden Description",
          "--interaction",
          "blocking",
          "--wait",
          "1",
        ],
        environment: env,
        stdin: makeStdin(
          JSON.stringify({
            kind: "spec",
            title: "Original Title",
            description: "Original Description",
            interactionMode: "passive",
            initialState: { enabled: true },
            nodes: [{ type: "switch", stateKey: "enabled", label: "Enabled" }],
          }),
        ),
        output: out2.stream,
        diagnosticOutput: err2.stream,
      });
      expect(code2).toBe(0);
      const parsed2 = JSON.parse(out2.text()) as {
        status: string;
        card: {
          kind: string;
          interactionMode: string;
          status: string;
          payload: { title: string; description?: string; interactionMode: string };
        };
      };
      expect(parsed2.status).toBe("pending_async");
      expect(parsed2.card.kind).toBe("spec");
      expect(parsed2.card.status).toBe("pending");
      expect(parsed2.card.interactionMode).toBe("blocking");
      expect(parsed2.card.payload).toMatchObject({
        title: "Overridden Title",
        description: "Overridden Description",
        interactionMode: "blocking",
      });

      // 3. --height is rejected for --mode spec
      const out3 = captureStream();
      const err3 = captureStream();
      const code3 = await runDelegationCli({
        arguments: [
          "ui",
          "render",
          "--mode",
          "spec",
          "--height",
          "240",
          "--file",
          specFile,
          "--title",
          "Invalid height",
        ],
        environment: env,
        output: out3.stream,
        diagnosticOutput: err3.stream,
      });
      expect(code3).toBe(1);
      expect(err3.text()).toContain("--height is only supported with --mode html");

      // 4. --wait returns submitted spec state synchronously
      const out4 = captureStream();
      const err4 = captureStream();
      const waitCliPromise = runDelegationCli({
        arguments: [
          "ui",
          "render",
          "--mode",
          "spec",
          "--file",
          "-",
          "--title",
          "Sync Spec Wait",
          "--interaction",
          "blocking",
          "--wait",
          "10",
        ],
        environment: env,
        stdin: makeStdin(
          JSON.stringify({
            initialState: { qps: 50 },
            nodes: [{ type: "slider", stateKey: "qps", label: "QPS", min: 10, max: 200 }],
          }),
        ),
        output: out4.stream,
        diagnosticOutput: err4.stream,
      });

      // Poll until the newly created card appears, then submit it.
      let syncCardId: string | undefined;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const listed = await service.listCards({ threadId: "thread-spec-cli", status: "pending" });
        const found = listed.cards.find((entry) => entry.payload.title === "Sync Spec Wait");
        if (found) {
          syncCardId = found.cardId;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(syncCardId).toBeDefined();
      await service.submitCard(syncCardId!, {
        kind: "spec",
        state: { qps: 180 },
        summary: "QPS 180",
      });
      const code4 = await waitCliPromise;
      expect(code4).toBe(0);
      expect(JSON.parse(out4.text())).toMatchObject({
        status: "submitted",
        cardId: syncCardId,
        card: {
          status: "submitted",
          submission: { kind: "spec", state: { qps: 180 }, summary: "QPS 180" },
        },
      });
    } finally {
      service.close();
      await controlServer.close();
    }
  });

  it("upgrades existing v1 and v2 private codexhost-ui skill files on disk to v3 without ui withdraw", async () => {
    for (const oldVersion of [1, 2]) {
      const dir = await makeTempDir();
      const dataDir = path.join(dir, ".codexhost");
      const dest = uiCardsSkillPath({ dataDirectory: dataDir });
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(
        dest,
        `---\nname: codexhost-ui\nversion: ${oldVersion}\n---\nold v${oldVersion} skill\n`,
        "utf8",
      );

      const updated = await ensureUiCardsSkill({ dataDirectory: dataDir });
      expect(updated.status).toBe("updated");
      expect(updated.version).toBe(3);
      expect(UI_CARDS_SKILL_VERSION).toBe(3);

      const written = await readFile(dest, "utf8");
      expect(written).toBe(CODEXHOST_UI_SKILL);
      expect(written).toContain("version: 3");
      expect(written).not.toContain("ui withdraw");
      expect(written).toContain("To revise an earlier card, publish a new card alongside it");
      expect(written).toContain("### `ui render --mode spec` — Native Declarative Card");
      expect(written).toContain("formatNumber");

      const unchanged = await ensureUiCardsSkill({ dataDirectory: dataDir });
      expect(unchanged.status).toBe("current");
      expect(unchanged.version).toBe(3);
    }
  });

  it("rejects get, wait, and withdraw when boundThreadId does not own the card", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: path.join(dir, "store") });
    await store.initialize();
    const service = new UiCardsService({ store });

    const card = await service.createHtmlCard({
      threadId: "thread-owner",
      title: "Owner card",
      interactionMode: "blocking",
      html: "<div>owner</div>",
    });

    const otherAuth = { kind: "agent" as const, boundThreadId: "thread-other" };
    await expect(
      routeUiCardsGetRequest(service, { cardId: card.cardId }, otherAuth),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      routeUiCardsPostRequest(service, UI_CARDS_CLI_WAIT, { cardId: card.cardId }, otherAuth),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      routeUiCardsPostRequest(service, UI_CARDS_CLI_WITHDRAW, { cardId: card.cardId }, otherAuth),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Owner thread still succeeds.
    const ownerAuth = { kind: "agent" as const, boundThreadId: "thread-owner" };
    await expect(
      routeUiCardsGetRequest(service, { cardId: card.cardId }, ownerAuth),
    ).resolves.toMatchObject({ card: { cardId: card.cardId } });

    service.close();
    await store.close();
  });
});
