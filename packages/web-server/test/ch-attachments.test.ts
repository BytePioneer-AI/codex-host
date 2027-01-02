import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { it } from "node:test";
import { ChAttachments } from "../src/ch-attachments.ts";
import { ChThreadView } from "../src/ch-thread-view.ts";
import { ChThreadHistory } from "../src/ch-thread-history.ts";
import {
  inspectImage,
  readImageFile,
  readImageFileAsync,
  WebImages,
  WEB_IMAGE_LIMITS,
} from "../src/web-images.ts";
import { DataDir } from "../src/store.ts";
import { FakeChChannel } from "./support/ch-channel.ts";
import { FakeChHost } from "./support/ch-host.ts";
import { nativeImageInput, PNG } from "./support/image.ts";

function view(attachments: ChAttachments, input: unknown[], id = "thread") {
  const host = new FakeChHost();
  const row = host.add(id, "/workspace");
  const original = row.turns[0]?.items[0];
  assert.ok(original);
  original.content = input;
  const rendered = new ChThreadView(
    { ...row, turns: [] },
    "fake",
    () => {},
    0,
    0,
    () => false,
    (parts) => attachments.project(id, parts),
  );
  rendered.update(structuredClone(row));
  const event = rendered.log.events.find((event) => event.type === "user/message");
  assert.ok(event);
  const message = event.data as {
    content: Array<{
      type: string;
      text?: string;
      attachment?: { attachmentId: string; bytes: number; name: string };
    }>;
  };
  const ref = message.content.find((part) => part.type === "image")?.attachment;
  assert.ok(ref);
  return { rendered, ref, message };
}

function assistantImageRefs(rendered: ChThreadView) {
  return rendered.log.events.flatMap((event) => {
    if (event.type !== "assistant/message") return [];
    const content = (event.data as { message?: { content?: unknown[] } }).message?.content ?? [];
    return content.flatMap((part) => {
      if (!part || typeof part !== "object") return [];
      const image = part as {
        type?: string;
        attachment?: { attachmentId: string; bytes: number; width: number; height: number };
      };
      return image.type === "image" && image.attachment ? [image.attachment] : [];
    });
  });
}

it("opens a large local rollout with deferred images and reads only displayed native references", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-large-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChChannel();
  const row = host.add("large", root);
  mkdirSync(join(root, "sessions"));
  const path = join(root, "sessions", "rollout-large.jsonl");
  writeFileSync(path, "");
  truncateSync(path, 512 * 1024 * 1024);
  Object.assign(row, { path, historyMode: "paginated", modelProvider: "openai" });
  const turn = row.turns[0]!;
  const ref = { turnId: turn.id, itemId: "gen", index: 0, width: 32, height: 32 };
  const upload = { turnId: turn.id, itemId: "u", index: 1, sourceKey: "u:0" };
  turn.items = [
    {
      id: "u",
      type: "userMessage",
      content: [
        { type: "text", text: "Draw" },
        { type: "image", imageRef: upload },
      ],
    },
    { id: "gen", type: "imageGeneration", status: "completed", imageRef: ref },
    { id: "a", type: "agentMessage", phase: "final_answer", text: "Done" },
  ];
  const request = host.request.bind(host);
  let downloaded = false;
  let timelineLimit: unknown;
  const timeline = Promise.withResolvers<void>();
  host.request = async <T>(method: string, params: Record<string, unknown>) => {
    if (method === "thread/timeline/list") {
      timelineLimit = params.limit;
      await timeline.promise;
      return { data: [], nextCursor: null } as T;
    }
    if (method !== "thread/images/read") return request<T>(method, params);
    if (params.itemId === "u") {
      assert.deepEqual(params, { threadId: row.id, ...upload });
      return { url: "data:image/png;base64," + PNG } as T;
    }
    assert.deepEqual(params, { threadId: row.id, turnId: turn.id, itemId: "gen", index: 0 });
    downloaded = true;
    return { result: PNG } as T;
  };
  const attachments = new ChAttachments(
    new WebImages(new DataDir(root)),
    undefined,
    undefined,
    undefined,
    host,
  );
  const history = new ChThreadHistory(
    host,
    row,
    "codex",
    () => {},
    undefined,
    (input) => attachments.project(row.id, input),
    (file, key) => attachments.projectImageView(row.id, file, key),
  );
  const opened = history.refresh();
  try {
    await Promise.race([
      opened,
      new Promise<void>((_, reject) =>
        setTimeout(() => reject(new Error("history waited for the voice timeline")), 1000).unref(),
      ),
    ]);
  } finally {
    timeline.resolve();
  }
  assert.equal(host.snapshotOptions[0]?.nativeDeferImages, true);
  assert.equal(timelineLimit, 16);
  const [image] = assistantImageRefs(history);
  assert.ok(image);
  assert.equal(downloaded, false);
  assert.equal((await attachments.readAsync(history, image.attachmentId)).data, PNG);
  const user = history.log.events.find((event) => event.type === "user/message");
  const { content } = user!.data as { content: Array<{ attachment?: { attachmentId: string } }> };
  assert.equal(
    (await attachments.readAsync(history, content[1]!.attachment!.attachmentId)).data,
    PNG,
  );
  history.thread.turns[0]!.items = [];
  await assert.rejects(attachments.readAsync(history, image.attachmentId), /unavailable/u);
});

it("keeps generated images in the reply and authorizes only the projected native result", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-generated-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const attachments = new ChAttachments(new WebImages(new DataDir(root)));
  const host = new FakeChHost();
  const row = host.add("generation", root);
  const output = { type: "imageGeneration", status: "completed", result: PNG };
  row.turns[0]!.items = [
    { id: "u", type: "userMessage", content: [{ type: "text", text: "Draw" }] },
    { ...output, id: "one" },
    { id: "progress", type: "agentMessage", phase: "final", text: "Checking colors" },
    { id: "tool", type: "webSearch", query: "palette" },
    { id: "waiting", type: "agentMessage", phase: "final_answer", text: "Almost done" },
    { ...output, id: "two", result: `data:image/png;base64,${PNG}` },
    { id: "a", type: "agentMessage", phase: "final_answer", text: "Done" },
    { ...output, id: "failed", failure: "failed" },
    { ...output, id: "bad", result: `data:image/jpeg;base64,${PNG}` },
    { ...output, id: "path", result: undefined, savedPath: "/private/file.png" },
    { ...output, id: "url", result: "https://example.org/image.png" },
    { ...output, id: "corrupt", result: PNG + "!" },
  ];
  const history = new ChThreadHistory(
    host,
    row,
    "codex",
    () => {},
    undefined,
    undefined,
    (path, key) => attachments.projectImageView(row.id, path, key),
  );
  await history.refresh();
  const refs = assistantImageRefs(history);
  assert.equal(refs.length, 2);
  const [one, two] = refs;
  assert.ok(one && two);
  assert.notEqual(one.attachmentId, two.attachmentId);
  assert.equal(one.width, 32);
  assert.equal(attachments.read(history, one.attachmentId).data, PNG);
  assert.equal((await attachments.readAsync(history, two.attachmentId)).data, PNG);
  const events = history.log.events;
  assert.doesNotMatch(JSON.stringify(events), /codexhostImageView|iVBORw0KGgo|private\/file/u);
  const end = events.find((event) => event.type === "turn/end")!;
  const { finalAssistantSteps } = end.data as { finalAssistantSteps: number[] };
  const visible = events.flatMap((event) => {
    if (event.type !== "assistant/message") return [];
    const { step, message } = event.data as {
      step: number;
      message: { content: Array<{ type: string; text?: string }> };
    };
    return finalAssistantSteps.includes(step)
      ? message.content.flatMap((part) => (part.type === "image" ? ["image"] : (part.text ?? [])))
      : [];
  });
  assert.deepEqual(visible, ["image", "image", "Done"]);
  const revised = structuredClone(history.thread);
  const items = revised.turns[0]!.items;
  items[1]!.status = "failed";
  assert.throws(() => history.update(revised), { code: "host/items-replaced" });
  items.splice(1, 1);
  assert.throws(() => history.update(revised), { code: "host/items-replaced" });
  const turn = history.thread.turns[0]!;
  turn.items[1]!.result = PNG.slice(0, -6) + "AAAA==";
  assert.throws(() => attachments.read(history, one.attachmentId), /unavailable/u);
  turn.items = turn.items.filter((item) => item.id !== "two");
  await assert.rejects(attachments.readAsync(history, two.attachmentId), /unavailable/u);
});

it("renders and authorizes native clipboard/file paths without copying bytes or execution context", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-native-images-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "codex-clipboard-56c36986-6e9d-425b-9918-c06b13abdc72.png");
  writeFileSync(path, Buffer.from(PNG, "base64"));
  const images = new WebImages(new DataDir(join(root, "web")));
  const attachments = new ChAttachments(images);
  const content = nativeImageInput(path, "Can you see it?", "clipboard screenshot.png");
  const before = JSON.stringify(content);
  const { rendered, ref, message } = view(attachments, content);
  assert.equal(ref.name, "clipboard screenshot.png");
  assert.match(ref.attachmentId, /^ch-image:[a-f0-9]{64}$/u);
  assert.equal(message.content.find((part) => part.type === "text")?.text, "Can you see it?");
  assert.equal(attachments.read(rendered, ref.attachmentId).data, PNG);
  assert.equal(JSON.stringify(content), before, "presentation must not rewrite native history");
  assert.deepEqual(
    readdirSync(images.directory),
    [],
    "native bytes stay in their original location",
  );
  assert.deepEqual(readFileSync(path), Buffer.from(PNG, "base64"));
  const other = view(attachments, content, "other");
  assert.notEqual(other.ref.attachmentId, ref.attachmentId);
  assert.throws(() => attachments.read(other.rendered, ref.attachmentId), /unavailable/u);
  assert.throws(() => attachments.read(rendered, "ch-image:" + "0".repeat(64)), /unavailable/u);
  assert.throws(() => attachments.read(rendered, path), /unavailable/u);
  // A projected event is not sufficient if the current authoritative window no longer references it.
  const original = rendered.thread.turns[0]?.items[0];
  assert.ok(original);
  original.content = [{ type: "text", text: "Not an attachment" }];
  assert.throws(() => attachments.read(rendered, ref.attachmentId), /unavailable/u);
});

it("loads grouped native imageView attachments from the authoritative Thread", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-image-views-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "first.png");
  writeFileSync(path, Buffer.from(PNG, "base64"));
  const attachments = new ChAttachments(new WebImages(new DataDir(join(root, "web"))));
  const host = new FakeChHost();
  const row = host.add("image-views", "/workspace");
  const turn = row.turns[0];
  assert.ok(turn);
  turn.items = [
    { id: "u", type: "userMessage", content: [{ type: "text", text: "look" }] },
    { id: "image-1", type: "imageView", path },
  ];
  const rendered = new ChThreadView(
    { ...row, turns: [] },
    "fake",
    () => {},
    0,
    0,
    () => false,
    (parts) => attachments.project("image-views", parts),
    (image, itemKey) => attachments.projectImageView("image-views", image, itemKey),
  );
  rendered.update(structuredClone(row));
  const message = rendered.log.events.find((event) => event.type === "assistant/message");
  assert.ok(message);
  const content = (message.data as { message: { content: unknown[] } }).message.content;
  const ref = (
    content.find((part) => (part as { type?: string }).type === "image") as {
      attachment: { attachmentId: string };
    }
  ).attachment;
  assert.equal(attachments.read(rendered, ref.attachmentId).data, PNG);
});

it(
  "previews native imageViews in regular Windows directories and junctions without admitting user paths",
  { skip: process.platform !== "win32" },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "ch-view-junction-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const cwd = join(root, "workspace");
    const target = join(root, "media");
    const project = join(cwd, "project");
    mkdirSync(cwd);
    mkdirSync(join(target, "frames"), { recursive: true });
    symlinkSync(target, project, "junction");
    const path = join(project, "frames", "image.png");
    // The junction target and the tool's path can both differ from the spelling on disk.
    const alias = join(cwd, "alias");
    symlinkSync(join(root, "Media"), alias, "junction");
    const mixedCase = join(alias, "Frames", "IMAGE.PNG");
    const original = Buffer.from(PNG, "base64");
    const replacement = Buffer.concat([original, Buffer.from([1])]);
    writeFileSync(path, original);
    // A normal project under the temp root can be referenced with the other drive case.
    mkdirSync(join(cwd, "assets"));
    const plain = join(cwd, "assets", "image.png").replace(/^[A-Za-z]/u, (drive) =>
      drive === drive.toLowerCase() ? drive.toUpperCase() : drive.toLowerCase(),
    );
    writeFileSync(plain, original);
    const host = new FakeChHost();
    const row = host.add("codex-view", cwd);
    row.turns[0]!.items = [
      { id: "u", type: "userMessage", content: [{ type: "text", text: "look" }] },
      { id: "view", type: "imageView", path },
      { id: "mixed", type: "imageView", path: mixedCase },
      { id: "plain", type: "imageView", path: plain },
    ];
    const images = new WebImages(new DataDir(join(root, "web")));
    const attachments = new ChAttachments(images, undefined, (id) =>
      id === row.id ? cwd : undefined,
    );
    const history = new ChThreadHistory(
      host,
      row,
      "codex",
      () => {},
      undefined,
      undefined,
      (image, key) => attachments.projectImageView(row.id, image, key),
      {
        prewarmImages: async (turns) => {
          await attachments.prewarm(row.id, turns);
          assert.equal(
            view(attachments, nativeImageInput(path), row.id).ref.bytes,
            original.length,
          );
          // The tool may overwrite the file before synchronous projection.
          writeFileSync(path, replacement);
          writeFileSync(plain, replacement);
        },
      },
    );
    await history.refresh();
    const [ref, mixed, regular] = assistantImageRefs(history);
    assert.ok(ref && mixed && regular);
    assert.notEqual(mixed.attachmentId, ref.attachmentId);
    assert.notEqual(regular.attachmentId, ref.attachmentId);
    assert.equal(ref.bytes, original.length);
    assert.equal(mixed.bytes, original.length);
    assert.equal(regular.bytes, original.length);
    assert.equal((await attachments.readAsync(history, regular.attachmentId)).data, PNG);
    assert.equal((await attachments.readAsync(history, mixed.attachmentId)).data, PNG);
    assert.equal((await attachments.readAsync(history, ref.attachmentId)).data, PNG);
    assert.equal(attachments.read(history, ref.attachmentId).data, PNG);

    // Symlinked/junctioned image paths are readable directly without special-casing cwd.
    writeFileSync(path, original);
    assert.deepEqual(readImageFile(path), original);
    assert.deepEqual(await readImageFileAsync(path), original);
    assert.deepEqual(await readImageFileAsync(path, { nativeViewCwd: target }), original);
    symlinkSync(join(target, "frames"), join(target, "nested"), "junction");
    const nested = join(project, "nested", "image.png");
    assert.deepEqual(await readImageFileAsync(nested, { nativeViewCwd: cwd }), original);

    // A cold read must still compare the original fingerprint after snapshot eviction.
    writeFileSync(plain, original);
    const restored = new ChAttachments(images, undefined, () => cwd);
    assert.equal((await restored.readAsync(history, regular.attachmentId)).data, PNG);
    assert.equal(restored.read(history, regular.attachmentId).data, PNG);
    assert.equal(restored.projectImageView(row.id, path, "fresh").bytes, ref.bytes);
    assert.equal((await restored.readAsync(history, ref.attachmentId)).data, PNG);
    assert.equal(restored.read(history, ref.attachmentId).data, PNG);
    assert.equal((await restored.readAsync(history, mixed.attachmentId)).data, PNG);
    assert.equal(restored.read(history, mixed.attachmentId).data, PNG);
    writeFileSync(path, replacement);
    await assert.rejects(restored.readAsync(history, ref.attachmentId), /unavailable/u);
  },
);

it("projects imageViews from older pages with the configured attachment callback", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-image-view-page-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "older.png");
  writeFileSync(path, Buffer.from(PNG, "base64"));
  const attachments = new ChAttachments(new WebImages(new DataDir(join(root, "web"))));
  const host = new FakeChHost();
  const row = host.add("older-image-views", root);
  row.turns = Array.from({ length: 7 }, (_, index) => ({
    id: `turn-${index}`,
    status: "completed",
    items:
      index === 0
        ? [
            { id: "old-user", type: "userMessage", content: [{ type: "text", text: "look" }] },
            { id: "old-image", type: "imageView", path },
            { id: "old-output", type: "imageGeneration", status: "completed", result: PNG },
          ]
        : [
            {
              id: `user-${index}`,
              type: "userMessage",
              content: [{ type: "text", text: `Question ${index}` }],
            },
          ],
  }));
  const history = new ChThreadHistory(
    host,
    row,
    "codex",
    () => {},
    undefined,
    (parts) => attachments.project(row.id, parts),
    (image, itemKey) => attachments.projectImageView(row.id, image, itemKey),
  );
  await history.refresh();
  assert.equal(history.thread.turns.length, 5);
  await history.loadOlder();
  const [ref, generated] = assistantImageRefs(history);
  assert.ok(ref && generated);
  assert.equal((await attachments.readAsync(history, generated.attachmentId)).data, PNG);
  assert.equal(attachments.read(history, ref.attachmentId).data, PNG);
});

it("keeps the observed image available while a running tool overwrites its file", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-image-view-fingerprint-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "captured.png");
  writeFileSync(path, Buffer.from(PNG, "base64"));
  const attachments = new ChAttachments(new WebImages(new DataDir(join(root, "web"))));
  const host = new FakeChHost();
  const row = host.add("image-view-fingerprint", root);
  row.status = { type: "active" };
  row.turns = [
    {
      id: "turn",
      status: "inProgress",
      items: [
        { id: "user", type: "userMessage", content: [{ type: "text", text: "look" }] },
        { id: "image", type: "imageView", path },
        { id: "cmd", type: "commandExecution", command: "render", status: "inProgress" },
      ],
    },
  ];
  const rendered = new ChThreadView(
    { ...row, turns: [] },
    "fake",
    () => {},
    0,
    0,
    () => false,
    (parts) => attachments.project(row.id, parts),
    (image, itemKey) => attachments.projectImageView(row.id, image, itemKey),
  );
  rendered.update(structuredClone(row));
  const projected = assistantImageRefs(rendered);
  assert.equal(projected.length, 1);
  const attachmentId = projected[0]?.attachmentId ?? "";

  const changed = Buffer.from(PNG, "base64");
  changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 1;
  writeFileSync(path, changed);
  assert.doesNotThrow(() => rendered.update(structuredClone(row)));
  assert.deepEqual(assistantImageRefs(rendered), projected);
  assert.equal(attachments.read(rendered, attachmentId).data, PNG);
  // After eviction the replacement bytes still cannot satisfy the original observation.
  for (let index = 0; index < 64; index++) {
    attachments.projectImageView(row.id, path, `later-image-${index}`);
  }
  assert.throws(() => attachments.read(rendered, attachmentId), /unavailable/u);
  const replacement = join(root, "replacement.png");
  writeFileSync(replacement, Buffer.from(PNG, "base64"));
  const imageView = row.turns[0]?.items.find((item) => item.id === "image");
  assert.ok(imageView);
  imageView.path = replacement;
  assert.throws(() => rendered.update(structuredClone(row)), {
    code: "host/items-replaced",
  });
});

it("keeps an unavailable imageView placeholder unreadable after the file appears", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-image-view-unavailable-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "late.png");
  const attachments = new ChAttachments(new WebImages(new DataDir(join(root, "web"))));
  const host = new FakeChHost();
  const row = host.add("image-view-unavailable", root);
  row.turns = [
    {
      id: "turn",
      status: "completed",
      items: [
        { id: "user", type: "userMessage", content: [{ type: "text", text: "look" }] },
        { id: "image", type: "imageView", path },
      ],
    },
  ];
  const rendered = new ChThreadView(
    { ...row, turns: [] },
    "fake",
    () => {},
    0,
    0,
    () => false,
    (parts) => attachments.project(row.id, parts),
    (image, itemKey) => attachments.projectImageView(row.id, image, itemKey),
  );
  rendered.update(structuredClone(row));
  const projected = assistantImageRefs(rendered)[0];
  assert.ok(projected);
  assert.equal(projected.bytes, 0);

  writeFileSync(path, Buffer.from(PNG, "base64"));
  assert.throws(() => attachments.read(rendered, projected.attachmentId), /unavailable/u);
});

it("normalizes imageView file URLs and surrounding whitespace for projection and reads", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-image-view-path-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "normalized.png");
  writeFileSync(path, Buffer.from(PNG, "base64"));
  const attachments = new ChAttachments(new WebImages(new DataDir(join(root, "web"))));
  const host = new FakeChHost();
  const row = host.add("image-view-path", root);
  row.turns = [
    {
      id: "turn",
      status: "completed",
      items: [
        { id: "user", type: "userMessage", content: [{ type: "text", text: "look" }] },
        {
          id: "image",
          type: "imageView",
          path: `  ${pathToFileURL(path).href.replace(/^file:\/\//u, "file:")}  `,
        },
      ],
    },
  ];
  const rendered = new ChThreadView(
    { ...row, turns: [] },
    "fake",
    () => {},
    0,
    0,
    () => false,
    (parts) => attachments.project(row.id, parts),
    (image, itemKey) => attachments.projectImageView(row.id, image, itemKey),
  );
  rendered.update(structuredClone(row));
  const ref = assistantImageRefs(rendered)[0];
  assert.ok(ref);
  assert.equal(attachments.read(rendered, ref.attachmentId).data, PNG);
});

it("preserves trailing spaces in bare native imageView paths", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-image-view-trailing-space-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "image.png ");
  const trimmed = join(root, "image.png");
  writeFileSync(path, Buffer.from(PNG, "base64"));
  const other = Buffer.from(PNG, "base64");
  other[other.length - 2] = (other[other.length - 2] ?? 0) ^ 1;
  writeFileSync(trimmed, other);
  const attachments = new ChAttachments(new WebImages(new DataDir(join(root, "web"))));
  const host = new FakeChHost();
  const row = host.add("image-view-trailing-space", root);
  row.turns = [
    {
      id: "turn",
      status: "completed",
      items: [
        { id: "user", type: "userMessage", content: [{ type: "text", text: "look" }] },
        { id: "image", type: "imageView", path },
      ],
    },
  ];
  const rendered = new ChThreadView(
    { ...row, turns: [] },
    "fake",
    () => {},
    0,
    0,
    () => false,
    (parts) => attachments.project(row.id, parts),
    (image, itemKey) => attachments.projectImageView(row.id, image, itemKey),
  );
  rendered.update(structuredClone(row));
  const ref = assistantImageRefs(rendered)[0];
  assert.ok(ref);
  assert.equal(attachments.read(rendered, ref.attachmentId).data, PNG);
});

it("gives repeated imageViews of one path independent attachment identities", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-image-view-identity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "reused.png");
  writeFileSync(path, Buffer.from(PNG, "base64"));
  const attachments = new ChAttachments(new WebImages(new DataDir(join(root, "web"))));
  const host = new FakeChHost();
  const row = host.add("image-view-identity", root);
  row.turns = [
    {
      id: "turn-1",
      status: "completed",
      items: [
        { id: "user-1", type: "userMessage", content: [{ type: "text", text: "first" }] },
        { id: "image-1", type: "imageView", path },
      ],
    },
  ];
  const rendered = new ChThreadView(
    { ...row, turns: [] },
    "fake",
    () => {},
    0,
    0,
    () => false,
    (parts) => attachments.project(row.id, parts),
    (image, itemKey) => attachments.projectImageView(row.id, image, itemKey),
  );
  rendered.update(structuredClone(row));
  const first = assistantImageRefs(rendered)[0];
  assert.ok(first);
  assert.equal(attachments.read(rendered, first.attachmentId).data, PNG);

  const changed = Buffer.from(PNG, "base64");
  changed[changed.length - 2] = (changed[changed.length - 2] ?? 0) ^ 1;
  writeFileSync(path, changed);
  row.turns.push({
    id: "turn-2",
    status: "completed",
    items: [
      { id: "user-2", type: "userMessage", content: [{ type: "text", text: "second" }] },
      { id: "image-2", type: "imageView", path },
    ],
  });
  rendered.update(structuredClone(row));

  const refs = assistantImageRefs(rendered);
  assert.equal(refs.length, 2);
  assert.notEqual(refs[0]?.attachmentId, refs[1]?.attachmentId);
  assert.equal(attachments.read(rendered, refs[0]?.attachmentId ?? "").data, PNG);
  assert.equal(
    attachments.read(rendered, refs[1]?.attachmentId ?? "").data,
    changed.toString("base64"),
  );
  // A cached observation is only accessible while the native item is in the loaded thread.
  rendered.thread.turns = rendered.thread.turns.slice(1);
  assert.throws(() => attachments.read(rendered, first.attachmentId), /unavailable/u);
});

it("handles structured localImage/file URLs and inline images; never fetches external URLs", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-image-sources-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "original.png");
  writeFileSync(path, Buffer.from(PNG, "base64"));
  const childDir = join(root, "child");
  mkdirSync(childDir);
  const attachments = new ChAttachments(new WebImages(new DataDir(join(root, "web"))));
  for (const image of [
    { type: "localImage", path },
    { type: "localImage", path: `${root}/child/../original.png` },
    { type: "image", url: pathToFileURL(path).href },
    { type: "image", url: `data:image/png;base64,${PNG}` },
  ]) {
    const { rendered, ref } = view(attachments, [image, { type: "text", text: "Question" }]);
    assert.equal(attachments.read(rendered, ref.attachmentId).data, PNG);
  }
  for (const image of [
    { type: "image", url: "http://127.0.0.1:1/private.png" },
    { type: "image", url: "file://remote/share/private.png" },
    { type: "image", url: `file://${root}/%2e%2e/original.png` },
    { type: "image", url: "blob:private" },
    { type: "image", url: `data:image/jpeg;base64,${PNG}` },
    { type: "image", url: "data:image/svg+xml;base64,PHN2Zz4=" },
  ]) {
    const { rendered, ref } = view(attachments, [image]);
    assert.equal(ref.bytes, 0);
    assert.throws(() => attachments.read(rendered, ref.attachmentId), /unavailable/u);
  }
});

it("keeps missing, changed, invalid, and broken-symlink images as placeholders while reading valid symlink images", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-image-unavailable-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "image.png");
  const attachments = new ChAttachments(new WebImages(new DataDir(join(root, "web"))));
  const content = nativeImageInput(path, "Keep my request");
  const missing = view(attachments, content);
  assert.equal(missing.ref.bytes, 0);
  assert.equal(missing.message.content.at(-1)?.text, "Keep my request");
  assert.throws(() => attachments.read(missing.rendered, missing.ref.attachmentId), /unavailable/u);
  writeFileSync(path, Buffer.from(PNG, "base64"));
  assert.equal(
    attachments.read(missing.rendered, missing.ref.attachmentId).data,
    PNG,
    "explicit retry can recover a missing file",
  );
  const admitted = view(attachments, content);
  const changed = Buffer.from(PNG, "base64");
  changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 1;
  writeFileSync(path, changed);
  assert.throws(
    () => attachments.read(admitted.rendered, admitted.ref.attachmentId),
    /unavailable/u,
  );
  writeFileSync(path, "not an image");
  const invalid = view(attachments, content);
  assert.equal(invalid.ref.bytes, 0);
  assert.throws(() => attachments.read(invalid.rendered, invalid.ref.attachmentId), /unavailable/u);
  if (process.platform === "win32") return;
  const target = join(root, "target.png");
  writeFileSync(target, Buffer.from(PNG, "base64"));
  rmSync(path);
  symlinkSync(target, path);
  const linked = view(attachments, content);
  assert.equal(linked.ref.bytes, Buffer.from(PNG, "base64").length);
  assert.equal(attachments.read(linked.rendered, linked.ref.attachmentId).data, PNG);
  const directory = join(root, "directory");
  mkdirSync(directory);
  writeFileSync(join(directory, "image.png"), Buffer.from(PNG, "base64"));
  symlinkSync(directory, join(root, "linked-directory"));
  const parent = view(attachments, nativeImageInput(join(root, "linked-directory", "image.png")));
  assert.equal(attachments.read(parent.rendered, parent.ref.attachmentId).data, PNG);
  const broken = join(root, "broken.png");
  symlinkSync(join(root, "absent.png"), broken);
  const brokenView = view(attachments, nativeImageInput(broken));
  assert.equal(brokenView.ref.bytes, 0);
  assert.throws(
    () => attachments.read(brokenView.rendered, brokenView.ref.attachmentId),
    /unavailable/u,
  );
});

it("bounds native image reads and separates ordinary files without reading them", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-image-limits-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const attachments = new ChAttachments(new WebImages(new DataDir(join(root, "web"))));
  const path = join(root, "too-big.png");
  writeFileSync(path, Buffer.alloc(WEB_IMAGE_LIMITS.maxImageBytes + 1));
  const tooBig = view(attachments, nativeImageInput(path));
  assert.throws(() => attachments.read(tooBig.rendered, tooBig.ref.attachmentId), {
    code: "session/attachment-invalid",
    details: { reason: "IMAGE_TOO_LARGE" },
  });
  const dimension = Buffer.from(PNG, "base64");
  dimension.writeUInt32BE(8193, 16);
  writeFileSync(path, dimension);
  const tooWide = view(attachments, nativeImageInput(path));
  assert.equal(
    attachments.read(tooWide.rendered, tooWide.ref.attachmentId).data,
    dimension.toString("base64"),
  );
  dimension.writeUInt32BE(8192, 16);
  dimension.writeUInt32BE(8192, 20);
  writeFileSync(path, dimension);
  const tooManyPixels = view(attachments, nativeImageInput(path));
  assert.throws(() => attachments.read(tooManyPixels.rendered, tooManyPixels.ref.attachmentId), {
    code: "session/attachment-invalid",
    details: { reason: "IMAGE_TOO_MANY_PIXELS" },
  });
  const padded = Buffer.alloc(26 * 1024 * 1024);
  Buffer.from(PNG, "base64").copy(padded);
  const large = ["first.png", "second.png"].map((name) => {
    const path = join(root, name);
    writeFileSync(path, padded);
    return { type: "localImage", path };
  });
  const total = view(attachments, large);
  const overBudget = total.message.content.at(-1)?.attachment;
  assert.ok(overBudget);
  assert.equal(total.ref.bytes, padded.length);
  assert.equal(
    attachments.read(total.rendered, overBudget.attachmentId).data,
    padded.toString("base64"),
  );
  const many = Array.from({ length: 21 }, (_, index) => ({
    type: "localImage",
    path: join(root, `image-${index}.png`),
  }));
  for (const image of many) writeFileSync(image.path, Buffer.from(PNG, "base64"));
  const input = view(attachments, many);
  const last = input.message.content.at(-1)?.attachment;
  assert.ok(last);
  assert.equal(attachments.read(input.rendered, last.attachmentId).data, PNG);
  const original = nativeImageInput(join(root, "does-not-exist.png"), "Review")[0];
  assert.ok(original);
  const text = original.text.replace("Image attachment: true\n", "");
  const files = attachments.project("thread", [{ type: "text", text }]) as Array<{
    type: string;
    attachment?: { nativePath: string; name: string };
  }>;
  assert.equal(files[0]?.type, "file");
  assert.equal(files[0]?.attachment?.nativePath, join(root, "does-not-exist.png"));
  assert.deepEqual(readdirSync(join(root, "web", "attachments", "images")), []);
});

it("rebuilds native references after restart and only grants older-page images after loading them", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-native-history-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "codex-clipboard-old.png");
  writeFileSync(path, Buffer.from(PNG, "base64"));
  const data = new DataDir(join(root, "web"));
  const original = new ChAttachments(new WebImages(data));
  const content = nativeImageInput(path, "Older image question");
  const old = view(original, content);
  const restored = new ChAttachments(new WebImages(data));
  const host = new FakeChHost();
  const row = host.add("thread", root);
  row.turns = Array.from({ length: 7 }, (_, index) => ({
    id: `turn-${index}`,
    status: "completed",
    items: [
      {
        id: `message-${index}`,
        type: "userMessage",
        content: index === 0 ? content : [{ type: "text", text: `Question ${index}` }],
      },
    ],
  }));
  const history = new ChThreadHistory(
    host,
    row,
    "fake",
    () => {},
    undefined,
    (parts) => restored.project(row.id, parts),
  );
  await history.refresh();
  assert.throws(() => restored.read(history, old.ref.attachmentId), /unavailable/u);
  await history.loadOlder();
  assert.equal(restored.read(history, old.ref.attachmentId).data, PNG);
  assert.deepEqual(
    readdirSync(join(root, "web")),
    ["attachments"],
    "no native-image mapping/index is persisted",
  );
});

it("refreshes prewarmed fingerprint when a local image file changes on disk", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-prewarm-refresh-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const imageFile = join(root, "mutable.png");
  const originalBytes = Buffer.from(PNG, "base64");
  writeFileSync(imageFile, originalBytes);

  const attachments = new ChAttachments(new WebImages(new DataDir(join(root, "web"))));
  const content = nativeImageInput(imageFile, "Inspect image");
  await attachments.prewarm("thread", [
    {
      id: "turn-1",
      status: "completed",
      items: [{ id: "u1", type: "userMessage", content }],
    },
  ]);

  const first = view(attachments, content);
  assert.equal((await attachments.readAsync(first.rendered, first.ref.attachmentId)).data, PNG);

  // Overwrite the same path with different valid PNG bytes and different size.
  const updatedBytes = Buffer.concat([originalBytes, Buffer.from([0x00, 0x01, 0x02])]);
  writeFileSync(imageFile, updatedBytes);

  const second = view(attachments, content);
  const read = await attachments.readAsync(second.rendered, second.ref.attachmentId);
  assert.equal(read.data, updatedBytes.toString("base64"));
  assert.notEqual(second.ref.fingerprint, first.ref.fingerprint);
});

it("prewarms absolute local image paths containing .. segments while ignoring unsafe paths", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-prewarm-dotdot-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const childDir = join(root, "nested");
  mkdirSync(childDir);
  const imageFile = join(root, "chart.png");
  writeFileSync(imageFile, Buffer.from(PNG, "base64"));
  const dotDotPath = `${childDir}/../chart.png`;

  const attachments = new ChAttachments(new WebImages(new DataDir(join(root, "web"))));
  const content = [
    { type: "localImage", path: dotDotPath },
    { type: "localImage", path: "//server/share/unsafe.png" },
    { type: "localImage", path: `${root}/bad\u0000.png` },
  ];
  await attachments.prewarm("thread", [
    {
      id: "turn-1",
      status: "completed",
      items: [{ id: "u1", type: "userMessage", content }],
    },
  ]);

  const projected = view(attachments, [{ type: "localImage", path: dotDotPath }]);
  assert.equal(projected.ref.bytes, Buffer.from(PNG, "base64").length);
  assert.equal(
    (await attachments.readAsync(projected.rendered, projected.ref.attachmentId)).data,
    PNG,
  );
});

it("recovers overwritten same-path imageView snapshots from the thread's rollout JSONL across reopen and LRU eviction", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-image-view-rollout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = join(root, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const rolloutPath = join(sessionsDir, "rollout-2026-12-22-test.jsonl");
  const checkPath = join(root, "check.png");

  const base = Buffer.from(PNG, "base64");
  const imageA = Buffer.concat([base, Buffer.from([0x01])]);
  const imageB = Buffer.concat([base, Buffer.from([0x02])]);
  const imageC = Buffer.concat([base, Buffer.from([0x03])]);
  const b64A = imageA.toString("base64");
  const b64B = imageB.toString("base64");

  const host = new FakeChHost();
  const row = host.add("rollout-thread-1", root);
  row.path = rolloutPath;
  row.turns = [
    {
      id: "turn-1",
      status: "completed",
      items: [
        { id: "user-1", type: "userMessage", content: [{ type: "text", text: "check A" }] },
        { id: "call-a", type: "imageView", path: checkPath },
      ],
    },
    {
      id: "turn-2",
      status: "completed",
      items: [
        { id: "user-2", type: "userMessage", content: [{ type: "text", text: "check B" }] },
        { id: "call-b", type: "imageView", path: checkPath },
      ],
    },
  ];
  const rolloutLines = [
    JSON.stringify({ type: "session_meta", payload: { id: row.id } }),
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: "call-a",
        output: [{ type: "input_image", image_url: `data:image/png;base64,${b64A}` }],
      },
    }),
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call-b",
        output: [{ type: "input_image", image_url: `data:image/png;base64,${b64B}` }],
      },
    }),
  ];
  writeFileSync(rolloutPath, `${rolloutLines.join("\n")}\n`);
  // Simulate check.png already overwritten with C before reopening the session in Web.
  writeFileSync(checkPath, imageC);

  const attachments = new ChAttachments(
    new WebImages(new DataDir(join(root, "web"))),
    undefined,
    () => root,
    (id) => (id === row.id ? rolloutPath : undefined),
  );
  await attachments.prewarm(row.id, row.turns, rolloutPath);
  const rendered = new ChThreadView(
    { ...row, turns: [] },
    "codex",
    () => {},
    0,
    0,
    () => false,
    (parts) => attachments.project(row.id, parts),
    (image, itemKey) => attachments.projectImageView(row.id, image, itemKey),
  );
  rendered.update(structuredClone(row));
  const refs = assistantImageRefs(rendered);
  assert.equal(refs.length, 2);
  const [refA, refB] = refs;
  assert.ok(refA && refB && refA.fingerprint && refB.fingerprint);
  const hitA = await attachments.readBytesAsync(rendered, refA.attachmentId);
  assert.deepEqual(hitA.bytes, imageA);
  assert.equal(hitA.etag, `"${refA.fingerprint}"`);
  assert.equal((await attachments.readAsync(rendered, refB.attachmentId)).data, b64B);

  // Evict both entries from the in-memory LRU and delete the live file; rollout recovery still serves A and B.
  rmSync(checkPath);
  writeFileSync(join(root, "other.png"), imageC);
  for (let index = 0; index < 64; index++) {
    attachments.projectImageView(row.id, join(root, "other.png"), `evict-${index}`);
  }
  const recoveredA = await attachments.readBytesAsync(rendered, refA.attachmentId);
  assert.deepEqual(recoveredA.bytes, imageA);
  assert.equal(recoveredA.etag, `"${refA.fingerprint}"`);
  assert.equal((await attachments.readAsync(rendered, refB.attachmentId)).data, b64B);
});

it("keeps unavailable when rollout is missing, belongs to another thread, or lacks the matching call_id image", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-image-view-rollout-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = join(root, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const checkPath = join(root, "check.png");

  const base = Buffer.from(PNG, "base64");
  const imageA = Buffer.concat([base, Buffer.from([0x0a])]);
  const imageC = Buffer.concat([base, Buffer.from([0x0c])]);
  writeFileSync(checkPath, imageA);

  const wrongMetaRollout = join(sessionsDir, "rollout-wrong-meta.jsonl");
  writeFileSync(
    wrongMetaRollout,
    [
      JSON.stringify({ type: "session_meta", payload: { id: "other-thread" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "call-a",
          output: [
            {
              type: "input_image",
              image_url: `data:image/png;base64,${imageA.toString("base64")}`,
            },
          ],
        },
      }),
    ].join("\n"),
  );
  const badUrlRollout = join(sessionsDir, "rollout-bad-url.jsonl");
  writeFileSync(
    badUrlRollout,
    [
      JSON.stringify({ type: "session_meta", payload: { id: "guard-thread" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "call-a",
          output: [{ type: "input_image", image_url: "http://127.0.0.1/ssrf.png" }],
        },
      }),
    ].join("\n"),
  );

  const missingMetaRollout = join(sessionsDir, "rollout-missing-meta.jsonl");
  writeFileSync(
    missingMetaRollout,
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: "call-a",
        output: [
          {
            type: "input_image",
            image_url: `data:image/png;base64,${imageA.toString("base64")}`,
          },
        ],
      },
    }),
  );

  for (const rolloutPath of [
    join(sessionsDir, "rollout-missing.jsonl"),
    wrongMetaRollout,
    missingMetaRollout,
    badUrlRollout,
  ]) {
    writeFileSync(checkPath, imageA);
    const host = new FakeChHost();
    const row = host.add("guard-thread", root);
    row.path = rolloutPath;
    row.turns = [
      {
        id: "turn-1",
        status: "completed",
        items: [{ id: "call-a", type: "imageView", path: checkPath }],
      },
    ];
    const attachments = new ChAttachments(
      new WebImages(new DataDir(join(root, "web"))),
      undefined,
      () => root,
      (id) => (id === row.id ? rolloutPath : undefined),
    );
    const rendered = new ChThreadView(
      { ...row, turns: [] },
      "codex",
      () => {},
      0,
      0,
      () => false,
      (parts) => attachments.project(row.id, parts),
      (image, itemKey) => attachments.projectImageView(row.id, image, itemKey),
    );
    rendered.update(structuredClone(row));
    const ref = assistantImageRefs(rendered)[0];
    assert.ok(ref);

    // Overwrite disk file and evict LRU; none of the invalid rollouts may recover or serve C.
    writeFileSync(checkPath, imageC);
    for (let index = 0; index < 64; index++) {
      attachments.projectImageView(row.id, checkPath, `evict-${index}`);
    }
    await assert.rejects(() => attachments.readAsync(rendered, ref.attachmentId), /unavailable/u);
  }
});

it("preserves rollout fingerprints across byte-budget omission and pre-projection LRU eviction", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-image-view-rollout-meta-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = join(root, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const rolloutPath = join(sessionsDir, "rollout-meta-only.jsonl");
  const checkPath = join(root, "shared.png");
  const evictPath = join(root, "evict.png");

  const base = Buffer.from(PNG, "base64");
  const variants = Array.from({ length: 65 }, (_, index) =>
    Buffer.concat([base, Buffer.from([index])]),
  );
  const liveOverwrite = Buffer.concat([base, Buffer.from([0xff])]);
  writeFileSync(checkPath, liveOverwrite);
  writeFileSync(evictPath, liveOverwrite);

  const host = new FakeChHost();
  const row = host.add("rollout-meta-thread", root);
  row.path = rolloutPath;
  row.turns = [
    {
      id: "turn-meta",
      status: "completed",
      items: variants.map((_, index) => ({
        id: `call-${index}`,
        type: "imageView",
        path: checkPath,
      })),
    },
  ];
  writeFileSync(
    rolloutPath,
    [
      JSON.stringify({ type: "session_meta", payload: { id: row.id } }),
      ...variants.map((bytes, index) =>
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            call_id: `call-${index}`,
            output: [
              {
                type: "input_image",
                image_url: `data:image/png;base64,${bytes.toString("base64")}`,
              },
            ],
          },
        }),
      ),
    ].join("\n") + "\n",
  );

  const attachments = new ChAttachments(
    new WebImages(new DataDir(join(root, "web"))),
    undefined,
    () => root,
    (id) => (id === row.id ? rolloutPath : undefined),
  );
  await attachments.prewarm(row.id, row.turns, rolloutPath);

  // Evict all retained rollout bytes before synchronous projection happens.
  for (let index = 0; index < 64; index++) {
    attachments.projectImageView(row.id, evictPath, `evict-${index}`);
  }

  const rendered = new ChThreadView(
    { ...row, turns: [] },
    "codex",
    () => {},
    0,
    0,
    () => false,
    (parts) => attachments.project(row.id, parts),
    (image, itemKey) => attachments.projectImageView(row.id, image, itemKey),
  );
  rendered.update(structuredClone(row));

  const refs = assistantImageRefs(rendered) as Array<{
    attachmentId: string;
    bytes: number;
    width: number;
    height: number;
    fingerprint?: string;
  }>;
  assert.equal(refs.length, variants.length);
  assert.equal(refs[0]?.fingerprint, inspectImage(variants[0]!).leaf);
  assert.equal(refs[1]?.fingerprint, inspectImage(variants[1]!).leaf);
  assert.notEqual(refs[0]?.fingerprint, inspectImage(liveOverwrite).leaf);

  // On-demand read recovers exact rollout bytes even though live disk holds liveOverwrite.
  assert.equal(
    (await attachments.readAsync(rendered, refs[0]!.attachmentId)).data,
    variants[0]!.toString("base64"),
  );
  assert.equal(
    (await attachments.readAsync(rendered, refs[1]!.attachmentId)).data,
    variants[1]!.toString("base64"),
  );
});

it("does not double-count viewedImageBytes when concurrent readAsync calls backfill the same attachmentId", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-image-view-dedup-bytes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = join(root, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const rolloutPath = join(sessionsDir, "rollout-dedup-bytes.jsonl");
  const pathA = join(root, "a.png");
  const pathB = join(root, "b.png");

  const base = Buffer.from(PNG, "base64");
  const size = 18 * 1024 * 1024;
  const imageA = Buffer.alloc(size);
  base.copy(imageA);
  imageA[imageA.length - 1] = 0x0a;
  const imageB = Buffer.alloc(size);
  base.copy(imageB);
  imageB[imageB.length - 1] = 0x0b;
  writeFileSync(pathB, imageB);

  const host = new FakeChHost();
  const row = host.add("rollout-dedup-thread", root);
  row.path = rolloutPath;
  row.turns = [
    {
      id: "turn-dedup",
      status: "completed",
      items: [
        { id: "call-b", type: "imageView", path: pathB },
        { id: "call-a", type: "imageView", path: pathA },
      ],
    },
  ];
  writeFileSync(
    rolloutPath,
    [
      JSON.stringify({ type: "session_meta", payload: { id: row.id } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "call-a",
          output: [
            {
              type: "input_image",
              image_url: `data:image/png;base64,${imageA.toString("base64")}`,
            },
          ],
        },
      }),
    ].join("\n") + "\n",
  );

  const attachments = new ChAttachments(
    new WebImages(new DataDir(join(root, "web"))),
    undefined,
    () => root,
    (id) => (id === row.id ? rolloutPath : undefined),
  );
  // Prewarm stores call-a's metadata ref and loads call-b into viewedImages.
  await attachments.prewarm(row.id, row.turns, rolloutPath);
  const rendered = new ChThreadView(
    { ...row, turns: [] },
    "codex",
    () => {},
    0,
    0,
    () => false,
    (parts) => attachments.project(row.id, parts),
    (image, itemKey) => attachments.projectImageView(row.id, image, itemKey),
  );
  rendered.update(structuredClone(row));
  const [refB, refA] = assistantImageRefs(rendered);
  assert.ok(refB && refA);

  // Remove live file B and evict A from viewedImages while keeping B cached.
  rmSync(pathB);
  const cache = attachments as unknown as {
    viewedImages: Map<string, { ref: unknown; bytes: Buffer }>;
    viewedImageBytes: number;
  };
  const evictedA = cache.viewedImages.get(refA.attachmentId);
  assert.ok(evictedA);
  cache.viewedImages.delete(refA.attachmentId);
  cache.viewedImageBytes -= evictedA.bytes.length;

  // Two concurrent readAsync calls recover A and both invoke rememberImageView(A).
  const [firstA, secondA] = await Promise.all([
    attachments.readAsync(rendered, refA.attachmentId),
    attachments.readAsync(rendered, refA.attachmentId),
  ]);
  assert.equal(firstA.attachment.bytes, imageA.length);
  assert.equal(secondA.attachment.bytes, imageA.length);
  assert.equal(cache.viewedImageBytes, imageA.length + imageB.length);
  // Without subtracting existing bytes before re-inserting A, total would hit 54 MiB and evict B.
  assert.equal(attachments.read(rendered, refB.attachmentId).attachment.bytes, imageB.length);
});
