import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import { computerFiles } from "./peer-computer-native.ts";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const WINDOW = 60_000;
const keyName = "computer-ed25519.pem";
function transaction<T>(directory: string, work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(directory, "computer-security.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=3000; BEGIN IMMEDIATE");
    const value = work(db);
    db.exec("COMMIT");
    return value;
  } finally {
    db.close();
  }
}

async function checkOwner(file: string, create: boolean, launcher?: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid device key file");
  if (process.platform !== "win32") {
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600)
      throw new Error("Device key must be private to the current user");
    return;
  }
  await computerFiles(launcher, create ? "private-file" : "verify-file", [file]);
}

export async function computerIdentity(directory: string, launcher?: string) {
  const file = join(directory, keyName);
  if (!lstatSync(file, { throwIfNoEntry: false })) {
    const temp = file + "." + randomBytes(12).toString("hex");
    writeFileSync(temp, "", { mode: 0o600, flag: "wx" });
    try {
      await checkOwner(temp, true, launcher);
      const key = generateKeyPairSync("ed25519").privateKey;
      writeFileSync(temp, key.export({ format: "pem", type: "pkcs8" }));
      // Competing initializers prepare private files outside the lock. Publish only the winner.
      transaction(directory, () => {
        if (!lstatSync(file, { throwIfNoEntry: false })) renameSync(temp, file);
      });
    } finally {
      rmSync(temp, { force: true });
    }
  }
  await checkOwner(file, false, launcher);
  const key = createPrivateKey(readFileSync(file));
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Invalid device identity");
  return {
    key,
    publicKey: createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64"),
  };
}

function message(target: string, time: string, nonce: string, body: string) {
  // sourceId is covered by the digest of the exact transmitted JSON.
  return Buffer.from(
    JSON.stringify([
      "POST",
      "/api/peer/v1/computer",
      target,
      time,
      nonce,
      createHash("sha256").update(body).digest("hex"),
    ]),
  );
}
export function signComputer(key: KeyObject, target: string, body: string, now = Date.now()) {
  const nonce = randomBytes(24).toString("hex");
  const time = String(now);
  return {
    "x-computer-time": time,
    "x-computer-nonce": nonce,
    "x-computer-signature": sign(null, message(target, time, nonce, body), key).toString("base64"),
  };
}
export function verifyComputer(
  directory: string,
  publicKey: string,
  target: string,
  body: string,
  headers: IncomingHttpHeaders,
) {
  const time = headers["x-computer-time"],
    nonce = headers["x-computer-nonce"],
    signature = headers["x-computer-signature"];
  if (
    typeof time !== "string" ||
    !/^\d{13}$/u.test(time) ||
    Math.abs(Date.now() - Number(time)) > WINDOW ||
    typeof nonce !== "string" ||
    !/^\w{48}$/u.test(nonce) ||
    typeof signature !== "string" ||
    signature.length !== 88
  )
    return false;
  try {
    const key = createPublicKey({
      key: Buffer.from(publicKey, "base64"),
      type: "spki",
      format: "der",
    });
    if (
      key.asymmetricKeyType !== "ed25519" ||
      !verify(null, message(target, time, nonce, body), key, Buffer.from(signature, "base64"))
    )
      return false;
    return transaction(directory, (db) => {
      const now = Date.now();
      if (Math.abs(now - Number(time)) > WINDOW) return false;
      db.exec("CREATE TABLE IF NOT EXISTS seen (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL)");
      db.prepare("DELETE FROM seen WHERE expires < ?").run(now);
      return (
        db.prepare("INSERT OR IGNORE INTO seen VALUES (?,?)").run(nonce, Number(time) + WINDOW)
          .changes === 1
      );
    });
  } catch {
    return false;
  }
}
