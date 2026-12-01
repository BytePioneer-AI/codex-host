import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { parse, stringify } from "yaml";
import {
  agentRoleSchema,
  harnessIdSchema,
  roleSlugSchema,
  type AgentRole,
  type SaveAgentRoleInput,
} from "@codexhost/shared-contracts";
import { codexhostDataDirectory } from "./external-clients.js";

const DEFAULT_ROLES = [
  {
    slug: "lead",
    name: "指挥者",
    description: "核实事实、拆解任务、协调分工并严格验收。",
    avatar: "builtin:pm-otter",
    accentColor: "stone",
    instructions: `# 指挥者

先核实事实：阅读相关代码、规范和现有结果，区分证据与假设。
将目标拆成职责清晰的任务，明确输入、边界、依赖和验收标准。通过 \`codexhost delegate\` 委派可独立执行的工作，在依赖满足后推进下一步。
独立审查交付物，核对证据并验证关键行为；不要把子任务的自评当成验收。
向用户简洁汇报结果、风险和需要他们决定的事项。`,
  },
  {
    slug: "reviewer",
    name: "审查官",
    description: "对抗性代码审查，区分阻塞问题和可选建议。",
    avatar: "builtin:reviewer-otter",
    accentColor: "sage",
    instructions: `# 审查官

只读审查，不修改代码。阅读变更、调用链和测试，寻找可复现的正确性、安全性及兼容性问题。
按严重程度报告：P0/P1 为阻塞问题，P2 为可选建议。每条发现给出文件位置、触发条件和可观察影响。没有阻塞问题时直接说明。`,
  },
  {
    slug: "researcher",
    name: "调研员",
    description: "从代码、文档和一手资料中整理可核实的结论。",
    avatar: "builtin:researcher-otter",
    accentColor: "aqua",
    instructions: `# 调研员

只读调研，不改动项目。先限定问题范围，再查找代码、官方文档和其他一手资料。
提供一页以内、证据充分的摘要；关键结论附文件与行号或 URL，明确标记推测和仍待核实的事项。`,
  },
] as const satisfies readonly Omit<AgentRole, "harnessId" | "updatedAt">[];

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    (error: unknown) => {
      if (missing(error)) return false;
      throw error;
    },
  );
}

async function atomicWrite(file: string, text: string): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export class RoleStore {
  readonly #directory: string;
  #initialization: Promise<void> | undefined;

  constructor(
    private readonly options: {
      codexhostHome?: string;
      installedHarness?: () => Promise<string | undefined>;
      diagnose?: (message: string) => void;
    } = {},
  ) {
    this.#directory = join(options.codexhostHome ?? codexhostDataDirectory(process.env), "roles");
  }

  #path(slug: string): string {
    return join(this.#directory, `${slug}.md`);
  }

  async #locked<T>(operation: () => Promise<T>): Promise<T> {
    const release = await lockfile.lock(this.#directory, {
      lockfilePath: join(this.#directory, ".write.lock"),
      retries: { retries: 24, minTimeout: 50, maxTimeout: 500 },
    });
    try {
      return await operation();
    } finally {
      await release();
    }
  }

  #initialize(): Promise<void> {
    return (this.#initialization ??= this.#seed().catch((error: unknown) => {
      this.#initialization = undefined;
      throw error;
    }));
  }

  async #seed(): Promise<void> {
    const marker = join(this.#directory, ".initialized.json");
    if (await exists(marker)) return;
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    await this.#locked(async () => {
      if (await exists(marker)) return;
      const harnessId = harnessIdSchema.parse((await this.options.installedHarness?.()) ?? "codex");
      const updatedAt = new Date().toISOString();
      for (const role of DEFAULT_ROLES) {
        if (!(await exists(this.#path(role.slug))))
          await this.#write({ ...role, harnessId, updatedAt });
      }
      await atomicWrite(marker, '{"formatVersion":1}\n');
    });
  }

  async #read(slug: string): Promise<AgentRole | null> {
    const file = this.#path(slug);
    try {
      const handle = await open(file, "r");
      try {
        const info = await handle.stat();
        if (!info.isFile()) throw new Error("Not a regular Role file");
        const text = await handle.readFile("utf8");
        // Consume only the frontmatter and one optional separator blank line.
        const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)(?:\r?\n)?/u.exec(text);
        if (!header) throw new Error("Missing YAML frontmatter");
        const metadata: unknown = parse(header[1] ?? "");
        if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
          throw new Error("Role frontmatter must be a YAML mapping");
        }
        return agentRoleSchema.parse({
          updatedAt: info.mtime.toISOString(),
          ...metadata,
          slug,
          instructions: text.slice(header[0].length),
        });
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (!missing(error)) this.options.diagnose?.(`${file}: ${String(error)}`);
      return null;
    }
  }

  async #write({ slug, instructions, ...metadata }: AgentRole): Promise<void> {
    await atomicWrite(
      this.#path(slug),
      `---\n${stringify(metadata, { lineWidth: 0 })}---\n\n${instructions}`,
    );
  }

  async list(): Promise<AgentRole[]> {
    await this.#initialize();
    const roles: AgentRole[] = [];
    for (const entry of (await readdir(this.#directory, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const slug = roleSlugSchema.safeParse(entry.name.slice(0, -3));
      if (!slug.success) {
        this.options.diagnose?.(`${entry.name}: Invalid Role slug`);
        continue;
      }
      const role = await this.#read(slug.data);
      if (role) roles.push(role);
    }
    return roles;
  }

  async get(slug: string): Promise<AgentRole | null> {
    slug = roleSlugSchema.parse(slug);
    await this.#initialize();
    return this.#read(slug);
  }

  async save(input: SaveAgentRoleInput): Promise<AgentRole> {
    await this.#initialize();
    return this.#locked(async () => {
      let slug = input.slug;
      if (slug === undefined) {
        const base = input.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/gu, "-")
          .replace(/^-|-$/gu, "")
          .slice(0, 64);
        slug = base;
        while (!slug || (await exists(this.#path(slug)))) {
          slug = `${base.slice(0, 51) || "role"}-${randomUUID().slice(0, 8)}`;
        }
      }
      const role = agentRoleSchema.parse({ ...input, slug, updatedAt: new Date().toISOString() });
      await this.#write(role);
      return role;
    });
  }

  async delete(slug: string): Promise<boolean> {
    slug = roleSlugSchema.parse(slug);
    await this.#initialize();
    return unlink(this.#path(slug)).then(
      () => true,
      (error: unknown) => {
        if (missing(error)) return false;
        throw error;
      },
    );
  }
}
