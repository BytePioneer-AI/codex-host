import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
import { UiCardsService } from "../src/ui-cards-service.js";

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
    expect(helpOut.text()).toContain("codexhost ui <decide|render|withdraw>");

    // Missing CODEXHOST_THREAD_ID
    const errOut1 = captureStream();
    const errDiag1 = captureStream();
    const code1 = await runDelegationCli({
      arguments: ["ui", "withdraw", "card-123"],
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
      arguments: ["ui", "withdraw", "card-123"],
      environment: {
        [DELEGATION_RUNTIME_ENDPOINT_ENV]: "http://127.0.0.1:9",
        [DELEGATION_THREAD_ID_ENV]: "thread-1",
      },
      output: errOut2.stream,
      diagnosticOutput: errDiag2.stream,
    });
    expect(code2).toBe(1);
    expect(errDiag2.text()).toContain("仅限 CodexHost 托管会话内调用");
  });

  it("supports decide (--file and stdin), render --mode html, withdraw, GET /v1/ui-cards/:cardId, and --wait timeout exit 0", async () => {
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

      // 4. withdraw
      const out4 = captureStream();
      const err4 = captureStream();
      const code4 = await runDelegationCli({
        arguments: ["ui", "withdraw", createdDecide.cardId, "--reason", "Superseded"],
        environment: env,
        output: out4.stream,
        diagnosticOutput: err4.stream,
      });
      expect(code4).toBe(0);
      expect(JSON.parse(out4.text())).toMatchObject({
        status: "expired",
        cardId: createdDecide.cardId,
        card: { expiredReason: "withdrawn" },
      });
    } finally {
      service.close();
      await controlServer.close();
    }
  });
});
