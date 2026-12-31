/** A connection to the Codex voice service opened while the user is still speaking. */
import { setImmediate as nextTick } from "node:timers/promises";
import type * as UndiciModule from "undici";

/** Covers the longest recording (5 minutes); Node's built-in fetch drops idle sockets after 4 s. */
const IDLE_TIMEOUT_MS = 6 * 60_000;
const OPEN_TIMEOUT_MS = 5_000;

type Undici = typeof UndiciModule;

interface VoiceConnection {
  readonly dispatcher: UndiciModule.Dispatcher;
  post(url: string, file: Blob, name: string, init: VoicePostInit): Promise<Response>;
  open(url: string, headers: Readonly<Record<string, string>>): Promise<void>;
}

interface VoicePostInit {
  readonly headers: Record<string, string>;
  readonly redirect: "error";
  readonly signal: AbortSignal;
}

let connection: Promise<VoiceConnection> | undefined;
let handshake: Promise<void> = Promise.resolve();

async function connect(environment: NodeJS.ProcessEnv): Promise<VoiceConnection> {
  const loaded = (await import("undici")) as Undici & { readonly default?: Undici };
  // Code-split release bundles expose this CommonJS module only as `default`.
  const undici = typeof loaded.fetch === "function" ? loaded : loaded.default;
  if (!undici) throw new Error("undici is unavailable");
  // One conversation can record while another is still transcribing.
  const options = { connections: 2, keepAliveTimeout: IDLE_TIMEOUT_MS };
  const dispatcher =
    environment.NODE_USE_ENV_PROXY === "1"
      ? new undici.EnvHttpProxyAgent(options)
      : new undici.Agent(options);
  return {
    dispatcher,
    async open(url, headers) {
      const signal = AbortSignal.timeout(OPEN_TIMEOUT_MS);
      const response = await undici.fetch(url, { headers, signal, dispatcher });
      // Drain the refusal; an unread or cancelled body would close the socket.
      await response.arrayBuffer();
      // undici marks the socket reusable one tick later; an immediate upload would open another.
      await nextTick();
    },
    async post(url, file, name, init) {
      const body = new undici.FormData();
      body.append("file", file, name);
      const response = await undici.fetch(url, { ...init, method: "POST", body, dispatcher });
      return response as unknown as Response;
    },
  };
}

/** Best effort: every failure leaves transcription on its ordinary fetch. */
export function openVoiceConnection(
  url: string,
  headers: Readonly<Record<string, string>>,
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  handshake = open(url, headers, environment);
  return handshake;
}

async function open(
  url: string,
  headers: Readonly<Record<string, string>>,
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  connection ??= connect(environment);
  const opening = connection;
  try {
    await (await opening).open(url, headers);
  } catch {
    await closeVoiceConnection(opening);
  }
}

/** Use the prepared connection when there is one; only its own failure is sent again. */
export async function postVoiceAudio(
  url: string,
  file: Blob,
  name: string,
  init: VoicePostInit,
): Promise<Response> {
  // After a very short recording, the rest of this handshake is shorter than a new one.
  await handshake;
  const opened = connection;
  const prepared = await opened?.catch(() => undefined);
  if (prepared) {
    try {
      return await prepared.post(url, file, name, init);
    } catch (error) {
      if (init.signal.aborted) throw error;
      await closeVoiceConnection(opened);
    }
  }
  const body = new FormData();
  body.append("file", file, name);
  return fetch(url, { ...init, method: "POST", body });
}

/** Stop using this connection; a transcription already on it still finishes. */
export async function closeVoiceConnection(expected = connection): Promise<void> {
  if (connection !== expected) return;
  connection = undefined;
  const closing = await expected?.catch(() => undefined);
  void closing?.dispatcher.close().catch(() => undefined);
}
