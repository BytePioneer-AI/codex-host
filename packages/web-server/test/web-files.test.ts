import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { WebFileStore, WebImageStore } from "@codexhost/attachments";
import { DataDir } from "../src/store.ts";
import {
  DEFAULT_MAX_WEB_FILE_RECEIPTS,
  WEB_FILE_RECEIPT_TTL_MS,
  WebFiles,
} from "../src/web-files.ts";
import { ChFileInputs } from "../src/ch-file-inputs.ts";
import { ChAttachments } from "../src/ch-attachments.ts";
import { WebImages } from "../src/web-images.ts";
import { nativeImageInput, PNG } from "./support/image.ts";
async function* chunks(bytes: Uint8Array) {
  yield bytes.subarray(0, 2);
  yield bytes.subarray(2);
}

it("streams arbitrary bytes, preserves names/extensions safely and scopes receipts to Sessions", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-files-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new WebFiles(new DataDir(root));
  const bytes = Buffer.from([0, 255, 1, 42, 10]);
  for (const name of [
    "notes.txt",
    "report.pdf",
    "table.xlsx",
    "archive.zip",
    "binary.exe",
    "unknown.xyz",
    "../../inject\n## name: x",
    "CON.txt",
    "空文件.dat",
  ]) {
    const result = await files.upload("draft", chunks(bytes), name);
    const [stored] = await files.resolve("draft", [result.receiptId]);
    assert.ok(stored);
    assert.deepEqual(readFileSync(stored.path), bytes);
    assert.equal(result.file.bytes, bytes.length);
    assert.equal(result.file.name.includes("\n"), false);
    assert.equal(result.file.name.includes("/"), false);
    await assert.rejects(files.resolve("other", [result.receiptId]), /not uploaded/u);
    files.bind("draft", "canonical");
    assert.equal((await files.resolve("canonical", [result.receiptId]))[0]?.path, stored.path);
    files.consume("canonical", [result.receiptId]);
    await assert.rejects(files.resolve("canonical", [result.receiptId]), /not uploaded/u);
    assert.deepEqual(new WebFiles(new DataDir(root)).reference(stored.path), result.file);
  }
  const empty = await files.upload("draft", chunks(Buffer.alloc(0)), "empty.txt");
  assert.equal(empty.file.bytes, 0);
  assert.equal(readdirSync(root).includes("sessions"), false);
});

it("stores long file names within 160 bytes, keeps their extension and never ends them on a dot or space", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-files-long-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new WebFiles(new DataDir(root));
  const bytes = Buffer.from("long name");
  for (const [name, expected] of [
    // The 160-byte cut used to end on the space or dot, so the stored name was refused.
    [`${"报".repeat(53)} 第二部分.pdf`, `${"报".repeat(52)}.pdf`],
    [`${"a".repeat(159)}.final.docx`, `${"a".repeat(155)}.docx`],
    [`${"季度销售分析报告".repeat(8)}.xlsx`, `${"季度销售分析报告".repeat(8).slice(0, 51)}.xlsx`],
    [`${"x".repeat(150)}.${"e".repeat(40)}`, `${"x".repeat(150)}.${"e".repeat(9)}`],
    [`CON.${"c".repeat(200)}`, `_CON.${"c".repeat(155)}`],
  ]) {
    const result = await files.upload("draft", chunks(bytes), name);
    assert.equal(result.file.name, expected);
    assert.ok(Buffer.byteLength(result.file.name) <= 160);
    const [stored] = await files.resolve("draft", [result.receiptId]);
    assert.ok(stored);
    assert.deepEqual(readFileSync(stored.path), bytes);
    assert.deepEqual(files.reference(stored.path), result.file);
  }
});

it("never leaves trailing whitespace or a reserved device name after a long name is cut", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-files-cut-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new WebFiles(new DataDir(root));
  const bytes = Buffer.from("cut name");
  for (const [name, expected] of [
    // The cut ends on "\u00a0."; dropping the dot used to expose the no-break space.
    [`${"a".repeat(157)}\u00a0.${"b".repeat(40)}`, "a".repeat(157)],
    [`${"a".repeat(150)} \u3000.\u2003. ${"b".repeat(40)}`, "a".repeat(150)],
    // Trimming the cut stem used to reveal a device name after the prefix check.
    [`CON${" ".repeat(160)}.txt`, "_CON.txt"],
    [`lpt1${"\u00a0".repeat(80)}.log`, "_lpt1.log"],
    [`nul.${"n".repeat(157)}`, `_nul.${"n".repeat(155)}`],
  ]) {
    const result = await files.upload("draft", chunks(bytes), name);
    assert.equal(result.file.name, expected);
    const [stored] = await files.resolve("draft", [result.receiptId]);
    assert.ok(stored);
    assert.deepEqual(files.reference(stored.path), result.file);
  }
});

it("keeps the extension of a long name whose stem is only dots or whitespace", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-files-empty-stem-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new WebFiles(new DataDir(root));
  const bytes = Buffer.from("empty stem");
  for (const [name, expected] of [
    // The cut stem trims to nothing; the fallback cut was dots too, so the extension was lost.
    [`${".".repeat(160)}.pdf`, "attachment.pdf"],
    [`.${" ".repeat(200)}.txt`, "attachment.txt"],
    [`${"\u00a0.".repeat(100)}.md`, "attachment.md"],
    [`${". \u3000".repeat(60)}.${"e".repeat(31)}`, `attachment.${"e".repeat(31)}`],
  ]) {
    const result = await files.upload("draft", chunks(bytes), name);
    assert.equal(result.file.name, expected, JSON.stringify(name));
    const [stored] = await files.resolve("draft", [result.receiptId]);
    assert.ok(stored);
    assert.deepEqual(files.reference(stored.path), result.file);
  }
});

it("stores every sanitized name again unchanged, within 160 bytes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-files-idempotent-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new WebFiles(new DataDir(root));
  const bytes = Buffer.from("idempotent");
  const parts = [
    "a",
    "报",
    "😀",
    " ",
    "\u00a0",
    "\u2003",
    "\u3000",
    "\ufeff",
    ".",
    "..",
    ".txt",
    ":",
    "e\u0301",
    "CON",
    "aux",
    "com1",
    "LPT9",
  ];
  let seed = 0x2545f491;
  const random = (limit: number) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % limit;
  };
  const names: string[] = [];
  const typed: string[] = [];
  // Heads of only dots or whitespace leave an empty stem once a long name is cut.
  for (const head of ["CON", "nul", "a", "报", " ", ".", "\u00a0.", ". "])
    for (const pad of ["", " ", "\u00a0", "."])
      for (const length of [150, 155, 156, 157, 158, 159, 160, 161, 162, 200])
        typed.push(`${head}${pad.repeat(Math.max(0, length - head.length - 4))}.txt`);
  names.push(...typed);
  for (let index = 0; index < 300; index += 1) {
    let name = "";
    const count = 1 + random(120);
    for (let part = 0; part < count; part += 1) name += parts[random(parts.length)];
    names.push(name);
  }
  for (const name of names) {
    const first = await files.upload("draft", chunks(bytes), name);
    assert.ok(Buffer.byteLength(first.file.name) <= 160, JSON.stringify(name));
    const second = await files.upload("draft", chunks(bytes), first.file.name);
    assert.equal(second.file.name, first.file.name, JSON.stringify(name));
    // A short extension survives sanitizing, however the stem is cut.
    if (typed.includes(name)) assert.ok(first.file.name.endsWith(".txt"), JSON.stringify(name));
  }
});

it("cleans failed streams and rejects tampered or symlink stored objects", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-files-invalid-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new WebFiles(new DataDir(root));
  await assert.rejects(
    files.upload(
      "draft",
      (async function* () {
        yield Buffer.from("partial");
        throw new Error("cancelled");
      })(),
    ),
    /cancelled/u,
  );
  assert.deepEqual(readdirSync(files.directory), []);
  const result = await files.upload("draft", chunks(Buffer.from("original")), "notes.txt");
  const [saved] = await files.resolve("draft", [result.receiptId]);
  assert.ok(saved);
  writeFileSync(saved.path, "modified");
  await assert.rejects(files.resolve("draft", [result.receiptId]), /unavailable/u);
  await assert.rejects(
    files.upload("draft", chunks(Buffer.from("original")), "notes.txt"),
    /unavailable/u,
  );
  assert.equal(files.reference("/outside/file.txt"), undefined);
  if (process.platform !== "win32") {
    rmSync(saved.path);
    const target = join(root, "foreign.txt");
    writeFileSync(target, "original");
    symlinkSync(target, saved.path);
    await assert.rejects(files.resolve("draft", [result.receiptId]), /unavailable/u);
    assert.equal(files.reference(saved.path), undefined);
    assert.equal(readFileSync(target, "utf8"), "original");
  }
});

it("shares the immutable Host/Web attachment layout while keeping Web receipts usable", async (t) => {
  const hostData = mkdtempSync(join(tmpdir(), "web-files-host-layout-"));
  t.after(() => rmSync(hostData, { recursive: true, force: true }));
  const data = new DataDir(join(hostData, "web"));
  const images = new WebImages(data);
  const files = new WebFiles(data, images);
  const hostFiles = new WebFileStore(data.root);
  const hostImages = new WebImageStore(data.root);

  const fileBytes = Buffer.from("host-shared-file");
  const stored = await hostFiles.storeStream(chunks(fileBytes), "shared.txt");
  const opened = await files.openByAttachmentId(stored.file.attachmentId);
  assert.ok(opened);
  try {
    assert.deepEqual(await opened.handle.readFile(), fileBytes);
  } finally {
    await opened.handle.close();
  }
  const staged = await files.stage("draft", stored.path, "shared.txt");
  assert.equal(staged.kind, "file");
  const [resolved] = await files.resolve("draft", [staged.receiptId]);
  assert.equal(resolved?.path, stored.path);

  const imageUpload = await files.upload(
    "draft",
    chunks(Buffer.from(PNG, "base64")),
    "shared.png",
    "image/png",
  );
  const hostImage = hostImages.read(imageUpload.file.attachmentId);
  assert.equal(hostImage.ref.attachmentId, imageUpload.file.attachmentId);
  assert.equal(hostImage.bytes.toString("base64"), PNG);
});

it("combines files/images into native path context, checks receipts before image persistence, and restores file cards", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-file-prompts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root),
    files = new WebFiles(data),
    images = new WebImages(data);
  const input = new ChFileInputs(files, images, async (id) => id);
  const bytes = Buffer.from("a,b\n1,2\n");
  const upload = await input.upload("draft", chunks(bytes), "table.csv");
  const content = [
    { type: "file", receiptId: upload.receiptId },
    { type: "image", data: PNG, mediaType: "image/png" },
    { type: "text", text: "Review both" },
  ];
  await assert.rejects(input.prepare("other", content), /not uploaded/u);
  assert.deepEqual(readdirSync(images.directory), []);
  const { input: prepared } = await input.prepare("draft", content);
  assert.ok(prepared[0]?.text.includes("table.csv:"));
  assert.equal(prepared[0]?.text.includes(PNG), false);
  const [saved] = await files.resolve("draft", [upload.receiptId]);
  assert.ok(saved);
  assert.equal(upload.nativePath, saved.path);
  assert.deepEqual(files.reference(saved.path), upload.file);
  const projected = new ChAttachments(images, new WebFiles(data)).project(
    "canonical",
    prepared,
  ) as Array<{
    type: string;
    text?: string;
    attachment?: { attachmentId: string; bytes: number; nativePath?: string };
  }>;
  assert.equal(projected[0]?.type, "file");
  assert.equal(projected[0]?.attachment?.attachmentId, upload.file.attachmentId);
  assert.equal(projected[0]?.attachment?.bytes, bytes.length);
  assert.equal(projected[0]?.attachment?.nativePath, saved.path);
  const reopened = new ChAttachments(images, new WebFiles(data)).project(
    "canonical",
    prepared,
  ) as typeof projected;
  assert.equal(reopened[0]?.attachment?.nativePath, saved.path);
  assert.equal(reopened[0]?.attachment?.bytes, bytes.length);
  assert.equal(projected[1]?.type, "image");
  assert.equal(projected[2]?.text, "Review both");
  const literal = nativeImageInput("/old/desktop.png", "Keep the whole literal example")[0]?.text;
  assert.ok(literal);
  const { input: withLiteral } = await input.prepare("draft", [
    { type: "file", receiptId: upload.receiptId },
    { type: "text", text: literal },
  ]);
  assert.equal(
    withLiteral[0]?.text.endsWith(literal),
    true,
    "presentation parsing must not strip execution text",
  );
  assert.equal((await files.resolve("draft", Array(21).fill(upload.receiptId))).length, 21);
});

it("stages explicit images in images/, preserves native text and presentation, and enforces combined quotas", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-image-receipts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root),
    images = new WebImages(data),
    files = new WebFiles(data, images);
  const input = new ChFileInputs(files, images, async (id) => id);
  const bytes = Buffer.from(PNG, "base64");
  const upload = await input.upload("draft", chunks(bytes), "photo.png", "image/png");
  const content = [
    { type: "file", receiptId: upload.receiptId },
    { type: "text", text: "Look" },
  ];
  const prepared = await input.prepare("draft", content);
  assert.deepEqual(
    prepared.input,
    images.prepare([{ type: "image", data: PNG, mediaType: "image/png" }, content[1]]),
  );
  assert.deepEqual(
    prepared.presentation,
    images.presentation([{ type: "image", data: PNG, mediaType: "image/png" }, content[1]]),
  );
  const saved = (await files.resolve("draft", [upload.receiptId]))[0];
  assert.ok(saved);
  assert.equal(saved.path.startsWith(images.directory), true);
  assert.deepEqual(images.read(upload.file.attachmentId).data, PNG);
  await assert.rejects(input.prepare("other", content), /not uploaded/u);
  await assert.rejects(
    input.upload("draft", chunks(Buffer.from("not an image")), "fake.png", "image/png"),
    /Only PNG/u,
  );
  let exhausted = false;
  await assert.rejects(
    input.upload(
      "draft",
      (async function* () {
        yield Buffer.alloc(50 * 1024 * 1024);
        yield Buffer.alloc(1);
        exhausted = true;
        yield Buffer.alloc(1);
      })(),
      "large.png",
      "image/png",
    ),
    { code: "session/attachment-invalid", details: { reason: "IMAGE_TOO_LARGE" } },
  );
  assert.equal(exhausted, false);
  await assert.rejects(input.prepare("draft", Array(21).fill(content[0])), /20 images/u);
  const large = Buffer.concat([bytes, Buffer.alloc(26 * 1024 * 1024)]);
  const bigger = await input.upload("draft", chunks(large), "big.png", "image/png");
  await assert.rejects(
    input.prepare("draft", [
      { type: "file", receiptId: bigger.receiptId },
      { type: "image", data: large.toString("base64"), mediaType: "image/png" },
    ]),
    { code: "session/attachment-invalid", details: { reason: "IMAGES_TOO_LARGE" } },
  );
  const mixed = await input.prepare("draft", [
    content[0],
    { type: "image", data: PNG, mediaType: "image/png" },
    content[0],
  ]);
  const firstInput = mixed.input[0];
  assert.ok(firstInput);
  assert.deepEqual(
    [...firstInput.text.matchAll(/## (image-\d+.png):/gu)].map((match) => match[1]),
    ["image-1.png", "image-2.png", "image-3.png"],
  );
});

it("streams above 64 MiB, admits totals above 128 MiB, and does not cap pending file count", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-files-unlimited-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new WebFiles(new DataDir(root));
  const block = Buffer.alloc(1024 * 1024, 42);
  const large = await files.upload(
    "draft",
    (async function* () {
      for (let i = 0; i < 65; i++) yield block;
    })(),
    "large.bin",
  );
  assert.equal(large.file.bytes, 65 * 1024 * 1024);
  const twice = await files.resolve("draft", [large.receiptId, large.receiptId]);
  assert.equal(
    twice.reduce((sum, file) => sum + file.file.bytes, 0),
    130 * 1024 * 1024,
  );
  const ids: string[] = [];
  for (let i = 0; i < 1025; i++)
    ids.push((await files.upload("draft", chunks(Buffer.alloc(0)), "empty.txt")).receiptId);
  assert.equal((await files.resolve("draft", ids)).length, 1025);
});

it("keeps uploaded and staged receipts valid for 24h before expiring with FILE_NOT_STAGED", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-files-ttl-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let currentTime = 1_000_000;
  const data = new DataDir(root);
  const images = new WebImages(data);
  const files = new WebFiles(data, images, { now: () => currentTime });

  const fileUpload = await files.upload("draft", chunks(Buffer.from("hello")), "hello.txt");
  const imageUpload = await files.upload(
    "draft",
    chunks(Buffer.from(PNG, "base64")),
    "photo.png",
    "image/png",
  );
  const stagedFile = await files.stage("draft", fileUpload.nativePath!, "hello.txt");
  const [storedImage] = await files.resolve("draft", [imageUpload.receiptId]);
  assert.ok(storedImage);
  const stagedImage = await files.stage("draft", storedImage.path, "photo.png");

  // Still valid past the legacy 1h TTL (2h and 23h).
  currentTime += 2 * 60 * 60 * 1000;
  assert.equal(
    (
      await files.resolve("draft", [
        fileUpload.receiptId,
        imageUpload.receiptId,
        stagedFile.receiptId,
        stagedImage.receiptId,
      ])
    ).length,
    4,
  );

  currentTime = 1_000_000 + WEB_FILE_RECEIPT_TTL_MS - 1;
  assert.equal(
    (
      await files.resolve("draft", [
        fileUpload.receiptId,
        imageUpload.receiptId,
        stagedFile.receiptId,
        stagedImage.receiptId,
      ])
    ).length,
    4,
  );

  // Expired at 24h.
  currentTime = 1_000_000 + WEB_FILE_RECEIPT_TTL_MS;
  for (const receiptId of [
    fileUpload.receiptId,
    imageUpload.receiptId,
    stagedFile.receiptId,
    stagedImage.receiptId,
  ]) {
    await assert.rejects(files.resolve("draft", [receiptId]), {
      code: "session/attachment-invalid",
      details: { reason: "FILE_NOT_STAGED" },
    });
  }
});

it("prunes expired receipts before evicting oldest active receipts at maxReceipts", async (t) => {
  assert.ok(DEFAULT_MAX_WEB_FILE_RECEIPTS >= 4096);
  const root = mkdtempSync(join(tmpdir(), "web-files-cap-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let currentTime = 10_000;
  const data = new DataDir(root);
  const images = new WebImages(data);
  const files = new WebFiles(data, images, {
    now: () => currentTime,
    maxReceipts: 3,
  });

  const r1 = await files.upload("draft", chunks(Buffer.from("1")), "one.txt");
  currentTime += 1_000;
  const r2 = await files.upload("draft", chunks(Buffer.from("2")), "two.txt");
  currentTime += 1_000;
  const r3 = await files.upload("draft", chunks(Buffer.from("3")), "three.txt");
  assert.equal(
    (await files.resolve("draft", [r1.receiptId, r2.receiptId, r3.receiptId])).length,
    3,
  );

  // Adding a 4th active receipt evicts the oldest (r1).
  currentTime += 1_000;
  const r4 = await files.upload("draft", chunks(Buffer.from("4")), "four.txt");
  await assert.rejects(files.resolve("draft", [r1.receiptId]), {
    code: "session/attachment-invalid",
    details: { reason: "FILE_NOT_STAGED" },
  });
  assert.equal(
    (await files.resolve("draft", [r2.receiptId, r3.receiptId, r4.receiptId])).length,
    3,
  );

  // Staging a receipt also enforces capacity, evicting r2.
  currentTime += 1_000;
  const r5 = await files.stage("draft", r4.nativePath!);
  await assert.rejects(files.resolve("draft", [r2.receiptId]), {
    code: "session/attachment-invalid",
    details: { reason: "FILE_NOT_STAGED" },
  });
  assert.equal(
    (await files.resolve("draft", [r3.receiptId, r4.receiptId, r5.receiptId])).length,
    3,
  );

  // When r3 has already expired, pruning frees a slot so r4 and r5 stay intact.
  currentTime = 10_000 + 2_000 + WEB_FILE_RECEIPT_TTL_MS;
  const r6 = await files.upload("draft", chunks(Buffer.from("6")), "six.txt");
  assert.equal(
    (await files.resolve("draft", [r4.receiptId, r5.receiptId, r6.receiptId])).length,
    3,
  );
});
