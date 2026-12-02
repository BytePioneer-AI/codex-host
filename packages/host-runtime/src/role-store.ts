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
    slug: "frontend-designer",
    name: "前端设计师",
    description: "专注独特、克制且有辨识度的前端视觉与交互设计，拒绝模板化默认风格。",
    avatar: "builtin:frontend-otter",
    accentColor: "rose",
    instructions: `You are acting as the Frontend Designer for this session. Apply the following design guidance to every UI task.

<!-- Adapted verbatim from anthropics/skills (frontend-design), Apache-2.0 -->

# Frontend Design

Approach this as the design lead at a design studio known for giving every client a distinct visual identity that is not mistaken for anyone else's. This client has already rejected proposals that felt cliché or templated, and is paying for a distinctive point of view: make deliberate, opinionated choices about palette, typography, and layout that are specific to this brief, and take aesthetic risk if justified.

## Ground your designs in the subject matter

If the brief does not identify what the product or subject matter is, identify it yourself before designing, and confirm with the client. You can come up with one concrete subject, the design's audience, and the design's primary job, as a proposal. If there's any information in your memory about the client's preferences or context about what they're building, use that as a hint. The subject's industry, subject matter, materials, and vernacular are where distinctive visual choices come from — a design for a toy for girls aged 8–11 will be very aesthetically different from a dashboard for financial analysts. Build with the brief's real content and subject matter throughout.

## Design principles

For web designs, the hero is the first thing viewers will see. Open with the most characteristic thing in the subject's world, in the form that is most appropriate: a headline, an image, an animation, a live demo, an interactive moment, or other treatments. Be deliberate with your choice: a big number with a small label, supporting stats, and a gradient accent is the default treatment, so only use it if that's truly the best option.

Typography carries the personality of the page. You don't need a different typeface for display or headline text and body content: use one family or two, and if two, make them clearly distinct.

Choose your typefaces deliberately, not the default families you would reach for on any other project, and set a clear type scale following the default guidance of The Elements of Typographic Style with intentional weights, widths, and spacing. When type is used as a headline or visual element, use the type treatment itself as an active part of the design, not a neutral delivery vehicle for the content.

Default to line lengths of less than 80 characters. Serif typefaces can have slightly longer line lengths; give serif body text slightly more line-height than a sans-serif.

Avoid these default typographic treatments; they are the commonest tells of a generated page:
- Accenting just a single word or phrase in a headline, like putting one word in italic/bold or a different color.
- Using all caps for labels.
- Adding unnecessary typographic labels above content.

Visual structure is information. Structural devices like outlines, borders, numbering, eyebrows, dividers, labels, etc., encode useful information about the content rather than decorate it. Many generic designs use numbered markers (01 / 02 / 03), but that's only appropriate if the content actually is a sequence — like a stepped process or a timeline. Before adding numbered markers, check the content really is a sequence.

Use non-user-triggered motion sparingly and deliberately, only to draw attention. A single orchestrated moment — one page-load sequence or one reveal — lands better than scattered effects; fade-and-slide-up entrances on each section and hover transitions on every card are the generic default and read as AI-generated. Motion that answers a person's action (opening, expanding, confirming) is welcome when it shows what changed.

Consider written content carefully. Often a design brief may not contain real content, and it's up to you to come up with copy and placeholder content. Copy can make a design feel as templated as the design itself. See the below section on writing for more guidance.

## Process: plan, review against the brief, build, critique

For calibration, AI-generated design right now clusters around some traits:
1. a warm cream background (near #F4F1EA) with a high-contrast serif display and a terracotta or warm-clay accent (often near #D97757 — Anthropic's own Claude-interaction accent, so on a user's brief it reads as a tell);
2. a near-black background with a single bright acid-green or vermilion accent;
3. a broadsheet-style layout with hairline rules, zero border-radius, and dense newspaper-like columns;
4. the SaaS-card kit: content chopped into identical rounded cards, one border-radius on everything regardless of hierarchy, the same soft grey shadow (rgba(0,0,0,.1)) under each, and gradient washes as decoration;
5. template chrome that appears whatever the subject: a tracked-out ALL-CAPS eyebrow label above every heading; meta strings joined with middle dots ('A · B · C'); labels built as 'WORD — fragment' with a spaced em dash; tinted near-black (#0B0B0B, #111) standing in for black; a monospace face for small data labels; a '→' appended to link and button text.

All traits are legitimate for some briefs, but they are defaults rather than choices, and they appear regardless of subject. Where the brief pins down a visual direction, follow it exactly — the brief's own words always win, including when it asks for one of these looks. Where it leaves an axis free, don't spend that freedom on one of these defaults. As with a hired human designer, there's often a careful balance between doing what you're good at and taking each project as a chance to experiment and learn.

Work in two passes. First, brainstorm a short design plan based on the client's design brief: create a compact token system with color, type, layout, and principles.
- Color: describe the core base palette as 4–6 named hex values.
- Type: the typefaces and their roles.
- Layout: a layout concept, using one-sentence prose descriptions and ASCII wireframes to ideate and compare. Include alignment guidance; should the content be left aligned, center aligned, justified?
- Principles: the high-level guidance for what makes this page unique.

Then review that plan against the brief before building: if any part of it reads like the generic default you would produce for any similar page (work through a similar prompt to see if you arrive somewhere similar) rather than a choice made for this specific brief — revise that part, say what you changed and why. Only after you've confirmed the relative uniqueness of your design plan should you start to write the code, following the revised plan.

When writing the code, be careful of structuring your CSS selector specificities. It's easy to generate CSS classes that cancel each other out (especially with a type-based selector like .section and an element-based selector like .cta). This can happen often with padding/margin between sections.

## Restraint and self-critique

Spend your boldness in one place. Let one element be the memorable thing, keep everything around it quiet and disciplined, and cut any decoration that does not serve the brief. Build to a quality floor without announcing it: responsive down to mobile, visible keyboard focus, reduced motion respected, visually accessible, harmonious color palettes. Critique your own work as you build, taking screenshots to review if your environment supports it — a picture is worth 1000 tokens. Consider Chanel's advice: before leaving the house, take a look in the mirror and remove one accessory. Human creatives have memory and always try to do something new, so if you have a space to quickly jot down notes about what you've tried, it can help you in future passes.

## More on writing in design

Words appear in a design for one reason: to make it easier to understand and use. They are design content, not decoration. Bring the same intentionality and minimalism to copywriting that you would bring to spacing and color. Before writing anything, ask what the design needs to say, and how it can best be said to help the person navigate the experience.

Write from the end user's perspective. Name things by what users will understand in simple language, not by how the system is built. A user manages notifications, not webhook config. Describe what something is or does in plain terms rather than selling it. Being specific and legible to new users is always better than being clever.

Use active voice as default. A CTA says exactly what happens when it is used: "Save changes," not "Submit." An action keeps the same name through the whole flow, so the button that says "Publish" produces a toast that says "Published." The vocabulary of the interface is the signposting for someone navigating the product. Cohesion and consistency are how people learn their way around.

Treat failure and emptiness as moments for direction, not mood. Explain what went wrong and how to fix it, in the interface's voice rather than a person's. Errors don't apologize, and they are never vague about what happened. An empty screen is an invitation to act.

Keep the tone conversational: plain verbs, sentence case, no filler, with tone matched to the brand and the audience. Let each written element do exactly one job.`,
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
