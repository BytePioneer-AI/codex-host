import { execFile } from "node:child_process";
import type { GitHubStarState } from "@codexhost/shared-contracts";

const CODEXHOST_GITHUB_REPO = "BytePioneer-AI/codex-host";
const STAR_ENDPOINT = `user/starred/${CODEXHOST_GITHUB_REPO}`;
const AVAILABLE_TTL_MS = 300_000;
const UNAVAILABLE_TTL_MS = 60_000;
const UNAVAILABLE = Object.freeze({ ghAvailable: false, starred: false });

export class GitHubStar {
  #cached?: { state: GitHubStarState; expiresAt: number };
  #checking: Promise<GitHubStarState> | undefined;
  #adding: Promise<GitHubStarState> | undefined;

  constructor(private readonly baseEnv: NodeJS.ProcessEnv = process.env) {}

  status(): Promise<GitHubStarState> {
    if (this.#adding) return this.#adding;
    if (this.#cached && Date.now() < this.#cached.expiresAt) {
      return Promise.resolve(this.#cached.state);
    }
    if (this.#checking) return this.#checking;
    const checking = this.#run(false).then((state) => {
      // A PUT supersedes any GET that was started before it.
      if (this.#checking === checking) {
        this.#checking = undefined;
        this.#cache(state);
      }
      return this.#adding ?? this.#cached?.state ?? state;
    });
    this.#checking = checking;
    return checking;
  }

  star(): Promise<GitHubStarState> {
    if (this.#adding) return this.#adding;
    this.#checking = undefined;
    this.#adding = this.#run(true).then((state) => {
      this.#cache(state);
      this.#adding = undefined;
      return state;
    });
    return this.#adding;
  }

  #cache(state: GitHubStarState): void {
    this.#cached = {
      state,
      expiresAt: Date.now() + (state.ghAvailable ? AVAILABLE_TTL_MS : UNAVAILABLE_TTL_MS),
    };
  }

  #run(add: boolean): Promise<GitHubStarState> {
    const env: NodeJS.ProcessEnv = {
      ...this.baseEnv,
      GH_HOST: "github.com",
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
      LC_ALL: "C",
    };
    if (process.platform === "darwin") {
      const path = this.baseEnv.PATH || "/usr/bin:/bin";
      env.PATH = `${path}:/opt/homebrew/bin:/usr/local/bin`;
    }
    return new Promise<GitHubStarState>((resolve) => {
      execFile(
        "gh",
        add ? ["api", "--method", "PUT", STAR_ENDPOINT] : ["api", STAR_ENDPOINT],
        { env, timeout: 10_000, windowsHide: true, encoding: "utf8" },
        (error, _stdout, stderr) => {
          if (!error) resolve({ ghAvailable: true, starred: true });
          else if (!add && error.code === 1 && !error.killed && /\(HTTP 404\)/u.test(stderr)) {
            resolve({ ghAvailable: true, starred: false });
          } else resolve(UNAVAILABLE);
        },
      );
    }).catch(() => UNAVAILABLE);
  }
}

export const githubStar = new GitHubStar();
