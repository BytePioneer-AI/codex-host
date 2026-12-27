import { readFileSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync } from "node:fs";
import http from "node:http";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { sha256Hex } from "./crypto.mjs";
import { createAccountWorkerHandler } from "./index.mjs";

const MIGRATIONS_DIR = resolve(import.meta.dirname, "../migrations");

export function createLocalD1(sqliteDb) {
  function wrapStatement(sql, params = []) {
    return {
      bind(...nextParams) {
        return wrapStatement(sql, nextParams);
      },
      async first(columnName) {
        const stmt = sqliteDb.prepare(sql);
        const row = stmt.get(...params);
        if (!row) return null;
        if (columnName !== undefined) return row[columnName] ?? null;
        return { ...row };
      },
      async all() {
        const stmt = sqliteDb.prepare(sql);
        const rows = stmt.all(...params);
        return {
          results: rows.map((r) => ({ ...r })),
          success: true,
          meta: { changes: 0 },
        };
      },
      async run() {
        const stmt = sqliteDb.prepare(sql);
        const info = stmt.run(...params);
        return {
          success: true,
          meta: {
            changes: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
          },
        };
      },
      _sql: sql,
      _params: params,
    };
  }

  return {
    prepare(sql) {
      return wrapStatement(sql, []);
    },
    async exec(sql) {
      sqliteDb.exec(sql);
    },
    async batch(statements) {
      const results = [];
      sqliteDb.exec("BEGIN IMMEDIATE");
      try {
        for (const stmt of statements) {
          const sql = stmt._sql;
          const params = stmt._params;
          const compiled = sqliteDb.prepare(sql);
          if (/^\s*select\b/i.test(sql)) {
            const rows = compiled.all(...params);
            results.push({
              results: rows.map((r) => ({ ...r })),
              success: true,
              meta: { changes: 0 },
            });
          } else {
            const info = compiled.run(...params);
            results.push({
              results: [],
              success: true,
              meta: {
                changes: Number(info.changes ?? 0),
                last_row_id: Number(info.lastInsertRowid ?? 0),
              },
            });
          }
        }
        sqliteDb.exec("COMMIT");
      } catch (err) {
        sqliteDb.exec("ROLLBACK");
        throw err;
      }
      return results;
    },
  };
}

function toUint8Array(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return new TextEncoder().encode(String(value ?? ""));
}

export function createLocalR2(dataDir = null) {
  const memoryStore = new Map();
  const rootDir = dataDir ? resolve(dataDir, "r2") : null;
  if (rootDir) {
    mkdirSync(rootDir, { recursive: true });
  }

  function safeDiskPaths(key) {
    const encoded = Buffer.from(key, "utf8").toString("base64url");
    return {
      dataPath: join(rootDir, `${encoded}.bin`),
      metaPath: join(rootDir, `${encoded}.meta.json`),
    };
  }

  function wrapR2Object(key, bytes, httpMetadata, httpEtag) {
    return {
      key,
      size: bytes.byteLength,
      httpMetadata: httpMetadata || {},
      httpEtag,
      async arrayBuffer() {
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
      async text() {
        return new TextDecoder().decode(bytes);
      },
    };
  }

  return {
    async get(key) {
      if (!rootDir) {
        const entry = memoryStore.get(key);
        if (!entry) return null;
        return wrapR2Object(key, entry.bytes, entry.httpMetadata, entry.httpEtag);
      }
      const { dataPath, metaPath } = safeDiskPaths(key);
      if (!existsSync(dataPath) || !existsSync(metaPath)) return null;
      const bytes = new Uint8Array(readFileSync(dataPath));
      const meta = JSON.parse(readFileSync(metaPath, "utf8"));
      return wrapR2Object(key, bytes, meta.httpMetadata, meta.httpEtag);
    },

    async put(key, value, options = {}) {
      const bytes = toUint8Array(value);
      const httpEtag = `"${(await sha256Hex(bytes)).slice(0, 32)}"`;
      const httpMetadata = options.httpMetadata || {};
      if (!rootDir) {
        memoryStore.set(key, { bytes: new Uint8Array(bytes), httpMetadata, httpEtag });
      } else {
        const { dataPath, metaPath } = safeDiskPaths(key);
        mkdirSync(dirname(dataPath), { recursive: true });
        writeFileSync(dataPath, bytes);
        writeFileSync(
          metaPath,
          JSON.stringify({ key, size: bytes.byteLength, httpMetadata, httpEtag }),
        );
      }
      return { key, size: bytes.byteLength, httpEtag };
    },

    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const key of list) {
        if (!rootDir) {
          memoryStore.delete(key);
        } else {
          const { dataPath, metaPath } = safeDiskPaths(key);
          rmSync(dataPath, { force: true });
          rmSync(metaPath, { force: true });
        }
      }
    },

    async list({ prefix = "", cursor, limit = 1000 } = {}) {
      const allEntries = [];
      if (!rootDir) {
        for (const [key, entry] of memoryStore.entries()) {
          if (key.startsWith(prefix)) {
            allEntries.push({ key, size: entry.bytes.byteLength, httpEtag: entry.httpEtag });
          }
        }
      } else if (existsSync(rootDir)) {
        for (const file of readdirSync(rootDir)) {
          if (!file.endsWith(".meta.json")) continue;
          const meta = JSON.parse(readFileSync(join(rootDir, file), "utf8"));
          if (typeof meta.key === "string" && meta.key.startsWith(prefix)) {
            allEntries.push({ key: meta.key, size: meta.size, httpEtag: meta.httpEtag });
          }
        }
      }
      allEntries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      const startIdx = cursor ? Number.parseInt(cursor, 10) || 0 : 0;
      const slice = allEntries.slice(startIdx, startIdx + limit);
      const nextIdx = startIdx + slice.length;
      const truncated = nextIdx < allEntries.length;
      return {
        objects: slice,
        truncated,
        ...(truncated ? { cursor: String(nextIdx) } : {}),
      };
    },
  };
}

export function createLocalEnvironment({ dataDir = null } = {}) {
  if (dataDir) {
    mkdirSync(dataDir, { recursive: true });
  }
  const dbPath = dataDir ? resolve(dataDir, "account.sqlite") : ":memory:";
  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec("PRAGMA foreign_keys = ON;");
  const migrationFiles = readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  for (const file of migrationFiles) {
    sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
  }

  return {
    sqlite,
    DB: createLocalD1(sqlite),
    SYNC_BUCKET: createLocalR2(dataDir),
  };
}

export async function startLocalDevServer({
  host = "127.0.0.1",
  port = 8787,
  dataDir = null,
  allowDevAuth = true,
  syncQuotaBytes = 100 * 1024 * 1024,
  adminUserIds = "",
  adminEmails = "",
  adminToken = "",
} = {}) {
  const signingKeyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ]);
  const publicJwk = await crypto.subtle.exportKey("jwk", signingKeyPair.publicKey);
  const kid = (await sha256Hex(publicJwk.x)).slice(0, 16);
  const localEnv = createLocalEnvironment({ dataDir });
  const handler = createAccountWorkerHandler({ signingKeyPair });

  let resolvedOrigin = `http://${host}:${port}`;

  const server = http.createServer(async (req, res) => {
    try {
      const targetUrl = new URL(req.url || "/", resolvedOrigin);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else if (v !== undefined) {
          headers.set(k, v);
        }
      }

      let body = undefined;
      if (req.method !== "GET" && req.method !== "HEAD") {
        const chunks = [];
        for await (const chunk of req) {
          chunks.push(chunk);
        }
        body = Buffer.concat(chunks);
      }

      const webReq = new Request(targetUrl.toString(), {
        method: req.method,
        headers,
        body,
      });

      const workerEnv = {
        DB: localEnv.DB,
        SYNC_BUCKET: localEnv.SYNC_BUCKET,
        ACCOUNT_ISSUER: resolvedOrigin,
        RELAY_AUDIENCE: "codexhost-relay-v2",
        SYNC_QUOTA_BYTES: String(syncQuotaBytes),
        ALLOW_DEV_AUTH: allowDevAuth ? "true" : "false",
        JWT_KEY_ID: kid,
        ...(adminUserIds ? { ADMIN_USER_IDS: adminUserIds } : {}),
        ...(adminEmails ? { ADMIN_EMAILS: adminEmails } : {}),
        ...(adminToken ? { ADMIN_TOKEN: adminToken } : {}),
      };

      const webRes = await handler(webReq, workerEnv);
      res.statusCode = webRes.status;
      for (const [k, v] of webRes.headers.entries()) {
        if (k.toLowerCase() === "set-cookie") continue;
        res.setHeader(k, v);
      }
      const setCookies =
        typeof webRes.headers.getSetCookie === "function" ? webRes.headers.getSetCookie() : [];
      if (setCookies.length > 0) {
        res.setHeader("set-cookie", setCookies);
      }
      const buf = Buffer.from(await webRes.arrayBuffer());
      res.end(buf);
    } catch (err) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ ok: false, error: err?.message || "internal_error" }));
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  resolvedOrigin = `http://${host}:${actualPort}`;

  return {
    server,
    origin: resolvedOrigin,
    port: actualPort,
    kid,
    db: localEnv.DB,
    bucket: localEnv.SYNC_BUCKET,
    sqlite: localEnv.sqlite,
    publicJwk: {
      kty: "OKP",
      crv: "Ed25519",
      alg: "EdDSA",
      use: "sig",
      kid,
      x: publicJwk.x,
    },
    async close() {
      await new Promise((r) => server.close(r));
      localEnv.sqlite.close();
    },
  };
}

function parseCliArgs(argv) {
  const opts = {
    host: process.env.HOST || "127.0.0.1",
    port: Number.parseInt(process.env.PORT || "8787", 10),
    dataDir: process.env.ACCOUNT_DEV_DATA_DIR || null,
    allowDevAuth: process.env.ALLOW_DEV_AUTH !== "false",
    adminUserIds: process.env.ADMIN_USER_IDS || "",
    adminEmails: process.env.ADMIN_EMAILS || "",
    adminToken: process.env.ADMIN_TOKEN || "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--host" && argv[i + 1]) {
      opts.host = argv[++i];
    } else if (arg === "--port" && argv[i + 1]) {
      opts.port = Number.parseInt(argv[++i], 10);
    } else if (arg === "--data-dir" && argv[i + 1]) {
      opts.dataDir = argv[++i];
    } else if (arg === "--allow-dev-auth=false") {
      opts.allowDevAuth = false;
    } else if (arg === "--allow-dev-auth=true") {
      opts.allowDevAuth = true;
    }
  }
  return opts;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const opts = parseCliArgs(process.argv.slice(2));
  const started = await startLocalDevServer(opts);
  console.log(
    `[codexhost-account-dev] listening=${started.origin} jwks=${started.origin}/.well-known/jwks.json allowDevAuth=${opts.allowDevAuth}`,
  );
  console.log(`[codexhost-account-dev] publicJwk=${JSON.stringify(started.publicJwk)}`);
  const shutdown = async () => {
    await started.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
