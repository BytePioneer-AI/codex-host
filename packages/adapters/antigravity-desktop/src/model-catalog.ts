import {
  harnessModelCatalogSchema,
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  type HarnessModelRef,
  type HarnessThinkingOptionId,
  type HarnessModelCatalog,
  type HarnessThinkingOption,
} from "@codexhost/shared-contracts";
import type { Menu, Row } from "./desktop-hub.js";

export type Selection = {
  model: HarnessModelRef;
  option?: HarnessThinkingOptionId;
  options: HarnessThinkingOption[];
  id: string;
  planner?: string;
};

// Older threads can retain an agentapi tier or a concrete coordinator ID
// which the current picker groups under Orchestrator.
export function agentApiModelKey(id: string) {
  switch (id) {
    case "default":
      return "flash";
    case "flash_lite":
      return "flashLite";
    case "flash":
    case "pro":
    case "gemini-pro-orchestrator":
    case "gemini-pro-orchestrator-neon":
      return id;
  }
}

export class DesktopModels {
  readonly catalog: HarnessModelCatalog;
  readonly #groups = new Map<string, Row[]>();
  constructor(private readonly menu: Menu) {
    const options = new Map<string, string>();
    for (const row of menu.rows) {
      const group = this.#groups.get(row.base) ?? [];
      group.push(row);
      this.#groups.set(row.base, group);
      if (row.level && row.effort) options.set(row.level, row.effort);
    }
    const models = Array.from(this.#groups, ([id, group]) => {
      const levels = group.flatMap((x) => (x.level ? [x.level] : []));
      const chosen = this.#preferred(group).level;
      return {
        ref: { id },
        label: group[0]!.label,
        ...(chosen
          ? { supportedThinkingOptionIds: [chosen, ...levels.filter((l) => l !== chosen)] }
          : {}),
      };
    });
    const active = menu.rows.find((r) => r.id === menu.selected);
    if (!models.length) throw new Error("No Desktop models.");
    this.catalog = harnessModelCatalogSchema.parse({
      ...(menu.partial ? { partial: true } : {}),
      models,
      defaultModel: { id: active?.base ?? models[0]!.ref.id },
      thinkingOptions: Array.from(options, ([id, label]) => ({ id, label })),
    });
  }

  #preferred(group: Row[]) {
    if (group[0]?.base === "orchestrator")
      return (
        group.find((r) => r.level === this.menu.defaultPlanner) ??
        group.find((r) => r.level && /-high(?:-effort)?$/u.test(r.level)) ??
        group[0]!
      );
    return (
      group.find((r) => r.id === this.menu.selected) ??
      group.find((r) => r.level === "medium") ??
      group[0]!
    );
  }

  resolve(
    ref = this.catalog.defaultModel!,
    level?: HarnessThinkingOptionId,
  ): Selection | undefined {
    if (ref.serviceTier) return;
    const original = this.menu.rows.find((r) => r.id === ref.id);
    const group = this.#groups.get(ref.id) ?? (original && this.#groups.get(original.base));
    if (!group) {
      if (!level && agentApiModelKey(ref.id)) return { model: ref, options: [], id: ref.id };
      return;
    }
    const row = level
      ? group.find((r) => r.level === level)
      : (!this.#groups.has(ref.id) && original) || this.#preferred(group);
    if (!row) return;
    const options = this.catalog.thinkingOptions.filter((opt) =>
      group.some((r) => r.level === opt.id),
    );
    const option = row.level ? harnessThinkingOptionIdSchema.parse(row.level) : undefined;
    return {
      model: harnessModelRefSchema.parse({ id: row.base }),
      options,
      id: row.id,
      ...(option ? { option } : {}),
      ...(row.base === "orchestrator" && row.level ? { planner: row.level } : {}),
    };
  }
}
