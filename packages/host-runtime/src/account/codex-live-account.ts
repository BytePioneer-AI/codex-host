import { readFileSync, statSync } from "node:fs";
import path from "node:path";

import { parseCodexAuthBytes } from "./codex-auth.js";

interface LiveAccount {
  /** Identifies the file contents, so an unchanged file is not parsed again. */
  file: string;
  /** Null without a file (signed out), undefined when the file names no stable account. */
  account: string | null | undefined;
}

function readLiveAccount(authFile: string, known?: LiveAccount): LiveAccount | undefined {
  try {
    const { dev, ino, size, mtimeMs } = statSync(authFile);
    const file = [dev, ino, size, mtimeMs].join(":");
    if (known?.file === file) return known;
    const auth = parseCodexAuthBytes(readFileSync(authFile));
    // Without these claims the slot ID follows the token and changes on every refresh.
    const stable = auth && (auth.kind === "api-key" || auth.sub || auth.accountId || auth.email);
    return { file, account: stable ? auth.slotId : undefined };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { file: "", account: null };
    // Read in the middle of a write: the next request looks again.
    return undefined;
  }
}

/**
 * Notices that another program (Codex CLI, the official app) signed in to another account.
 * Codex reads auth.json when it starts and keeps its account when the file names another one.
 */
export class CodexLiveAccountWatch {
  readonly #authFile: string;
  #started: string | null | undefined;
  #latest: LiveAccount | undefined;

  constructor(codexHome: string) {
    this.#authFile = path.join(codexHome, "auth.json");
  }

  /** Records the account of a Codex process that is about to start. */
  capture(): void {
    this.#latest = readLiveAccount(this.#authFile, this.#latest);
    this.#started = this.#latest?.account;
  }

  /** Whether auth.json names another account than the one the running process started with. */
  changed(): boolean {
    this.#latest = readLiveAccount(this.#authFile, this.#latest) ?? this.#latest;
    const account = this.#latest?.account;
    if (!account) return false;
    // The start could not tell the account, so there is nothing to compare with yet.
    if (this.#started === undefined) this.#started = account;
    return this.#started !== account;
  }
}
