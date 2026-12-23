import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { request } from "node:http";
import { agentApiModelKey } from "./model-catalog.js";
import { isModelId } from "./paths.js";
import { skillItems, type ConversationMetadata } from "./skills.js";
import { modelQuota, type ModelQuota } from "./quota.js";

export type Row = {
  base: string;
  label: string;
  id: string;
  level?: string;
  effort?: string;
};
export type Menu = {
  partial?: true;
  rows: Row[];
  selected?: string;
  defaultPlanner?: string;
  quotas?: ModelQuota[];
  selectedQuota?: string;
};
type Roles = { orchestrators: string[]; executors: string[] };
type Config = {
  clientModelConfigs: {
    modelId: string;
    label: string;
    disabled?: boolean;
    quotaInfo?: { remainingFraction?: unknown; resetTime?: unknown };
    modelOrAlias?: { model: string };
  }[];
  clientModelSorts?: { groups: { modelLabels: string[] }[] }[];
  groupedModels?: Record<
    string,
    {
      displayName: string;
      supportedThinkingLevels: { thinkingSuffix: string; thinkingDisplayName: string }[];
    }
  >;
  orchestratorModelRoles?: Roles;
};
type Method =
  | "GetAllCascadeTrajectories"
  | "GetCascadeModelConfigData"
  | "GetAvailableModels"
  | "GetMendelFlags"
  | "GetSlashCommands"
  | "StartCascade"
  | "SendUserCascadeMessage"
  | "HandleCascadeUserInteraction"
  | "CancelCascadeSteps"
  | "CancelCascadeInvocation";
export type HubCall = (method: Method, body?: object) => Promise<unknown>;

// Connect rejects the HTTP method or media type before invoking the RPC.
// Authentication and permission errors can also come from the handler.
function refused(status: number | undefined) {
  return status === 405 || status === 415;
}

// The Sidecar is a child of the Desktop hub. Ignore stale discovery files and CLI hubs.
export async function localHub(home: string): Promise<HubCall> {
  const dir = join(home, ".gemini", "antigravity", "daemon");
  for (const file of await readdir(dir)) {
    if (!/^hub_\d+\.json$/u.test(file)) continue;
    const h = await readFile(join(dir, file), "utf8")
      .then((s) => JSON.parse(s))
      .catch(() => null);
    if (
      h?.pid !== process.ppid ||
      h.subclientType !== "hub" ||
      !Number.isInteger(h.httpPort) ||
      file !== "hub_" + h.httpPort + ".json" ||
      !h.csrfToken
    )
      continue;
    return (method, body = {}) =>
      new Promise((resolve, reject) => {
        const fail = () => reject(new Error("Desktop hub request failed."));
        const req = request(
          {
            hostname: "127.0.0.1",
            port: h.httpPort,
            agent: false,
            method: "POST",
            path: "/exa.language_server_pb.LanguageServerService/" + method,
            headers: {
              "Content-Type": "application/json",
              "Connect-Protocol-Version": "1",
              "x-codeium-csrf-token": h.csrfToken,
            },
          },
          (res) => {
            let raw = "";
            res.setEncoding("utf8").on("data", (chunk) => {
              raw += chunk;
              if (raw.length > 4_000_000) res.destroy(new Error("Oversized response"));
            });
            res.on("error", fail);
            res.on("end", () => {
              if (res.statusCode !== 200) {
                if (method === "SendUserCascadeMessage" && res.complete && refused(res.statusCode))
                  return reject(
                    Object.assign(new Error("Desktop refused the message."), {
                      code: "nativeRejected",
                    }),
                  );
                return fail();
              }
              try {
                const reply: unknown = JSON.parse(raw);
                // ProtoJSON omits an empty repeated field. This RPC has only commands.
                if (
                  method === "GetSlashCommands" &&
                  reply !== null &&
                  typeof reply === "object" &&
                  !Array.isArray(reply) &&
                  Object.keys(reply).length === 0
                )
                  return resolve({ commands: [] });
                resolve(reply);
              } catch {
                fail();
              }
            });
          },
        );
        req.on("error", fail);
        req.setTimeout(
          method.startsWith("Get") ? 1200 : method.startsWith("Cancel") ? 5000 : 15000,
          () => req.destroy(new Error("Timeout")),
        );
        req.end(JSON.stringify(body));
      });
  }
  throw new Error("Desktop hub is unavailable.");
}

async function rolesOf(config: Config, call: HubCall): Promise<Roles | undefined> {
  if (
    config.orchestratorModelRoles?.orchestrators?.length &&
    config.orchestratorModelRoles.executors?.length
  )
    return config.orchestratorModelRoles;
  const flags = (await call("GetMendelFlags")) as {
    experimentConfig?: { experiments?: { keyString: string; string?: string }[] };
  };
  const value = flags.experimentConfig?.experiments?.find(
    (x) => x.keyString === "orchestrator-model-roles",
  )?.string;
  if (value) return JSON.parse(value);
}

function isCoordinator(id: string) {
  return /^gemini-pro-(?:coordinator|orchestrator)(?:-|$)/u.test(id);
}

// Desktop prefers High in the first available role family, then its highest available effort.
function preferredRole(rows: Row[]) {
  for (const level of ["high", "max", "xhigh", "medium", "low", "none"]) {
    const row = rows.find((r) => r.base === rows[0]?.base && r.level === level);
    if (row) return row;
  }
  return rows[0];
}

export async function readMenu(home: string, call: HubCall) {
  const data = (await call("GetCascadeModelConfigData")) as Config;
  const byLabel = new Map(
    data.clientModelConfigs
      .filter((c) => !c.disabled && isModelId(c.modelId))
      .map((c) => [c.label, c]),
  );
  const order = data.clientModelSorts?.flatMap((s) => s.groups.flatMap((g) => g.modelLabels)) ?? [];
  const configs = [...new Set(order.length ? order : byLabel.keys())].flatMap(
    (name) => byLabel.get(name) ?? [],
  );
  const models = new Map(configs.map((c) => [c.modelId, c.modelOrAlias?.model]));
  const grouped = new Map<string, Row[]>();
  for (const [base, group] of Object.entries(data.groupedModels ?? {})) {
    const rows = group.supportedThinkingLevels.flatMap(
      ({ thinkingSuffix: level, thinkingDisplayName: effort }) => {
        const id = [base + "-" + level, base + "-" + level + "-effort"].find((key) =>
          models.has(key),
        );
        return id ? [{ base, label: group.displayName, id, level, effort }] : [];
      },
    );
    for (const row of rows) grouped.set(row.id, rows);
  }
  const rows: Row[] = [];
  const seen = new Set<string>();
  const coordinator = configs.find((c) => isCoordinator(c.modelId));
  let executor: string | undefined;
  let defaultPlanner: string | undefined;
  const planners = new Map<string, string>();
  for (const { modelId: id, label } of configs) {
    if (coordinator && isCoordinator(id)) {
      if (id !== coordinator.modelId) continue;
      const roles = await rolesOf(data, call).catch(() => undefined);
      const families = [...new Set(grouped.values())];
      const choices = (ids: string[]) =>
        ids
          .flatMap((base) => families.find((group) => group[0]?.base === base) ?? [])
          .filter((x) => models.get(x.id));
      const candidates = choices(roles?.orchestrators ?? []);
      const executors = choices(roles?.executors ?? []);
      executor = models.get(preferredRole(executors)?.id ?? "");
      const first = preferredRole(candidates);
      if (executor && first) {
        defaultPlanner = first.id;
        for (const row of candidates) {
          planners.set(row.id, models.get(row.id)!);
          rows.push({
            base: "orchestrator",
            label: "Orchestrator",
            id: "orchestrator",
            level: row.id,
            effort: row.label + " " + row.effort,
          });
        }
      }
      continue;
    }
    const group = grouped.get(id);
    if (!group) {
      rows.push({ base: id, id, label });
      continue;
    }
    const base = group[0]!.base;
    if (!seen.has(base)) rows.push(...group);
    seen.add(base);
  }
  if (!rows.length) throw new Error("Desktop model list unavailable.");
  // The picker collapses coordinators into one entry, but Desktop can
  // publish distinct allowances for the individual coordinator models.
  const quotas = configs.flatMap((c) => {
    const quota = modelQuota(c.label, c.quotaInfo);
    if (!quota) return [];
    return [
      { ...quota, id: c.modelId, ...(coordinator === c ? { coordinator: true as const } : {}) },
    ];
  });
  const state = await readFile(
    join(home, ".gemini", "antigravity", "antigravity_state.pbtxt"),
    "utf8",
  ).catch(() => "");
  const last = /^last_selected_agent_model:\s*(MODEL_\w+)/mu.exec(state)?.[1];
  const selected = last ? configs.find((c) => c.modelOrAlias?.model === last)?.modelId : undefined;
  const menu: Menu = {
    rows,
    ...(quotas.length ? { quotas, ...(selected ? { selectedQuota: selected } : {}) } : {}),
    ...(coordinator && !defaultPlanner ? { partial: true } : {}),
    ...(defaultPlanner ? { defaultPlanner } : {}),
    ...(selected
      ? { selected: isCoordinator(selected) && defaultPlanner ? "orchestrator" : selected }
      : {}),
  };
  return { menu, models, executor, planners, requestedModel: coordinator?.modelOrAlias?.model };
}

// agentapi new-conversation defaults to the Flash tier. Its ordered choices
// can differ from the picker and from the App's defaultAgentModelId.
async function legacyModel(call: HubCall, id: string) {
  const key = agentApiModelKey(id);
  if (!key) return;
  const data = (await call("GetAvailableModels", { forceRefresh: false })) as {
    response?: {
      tieredModelIds?: { flashLite?: string[]; flash?: string[]; pro?: string[] };
      models?: Record<string, { model?: string; disabled?: boolean }>;
      deprecatedModelIds?: Record<string, { newModelId?: string }>;
    };
  };
  const ids =
    key === "flashLite" || key === "flash" || key === "pro"
      ? data.response?.tieredModelIds?.[key]
      : [key];
  if (!Array.isArray(ids)) return;
  for (const candidate of ids) {
    if (!isModelId(candidate)) continue;
    let detail = data.response?.models?.[candidate];
    // agentapi resolves a retired explicit ID once, without changing tier order.
    if ((!detail || detail.disabled) && candidate === key && isCoordinator(key)) {
      const target = data.response?.deprecatedModelIds?.[candidate]?.newModelId;
      if (isModelId(target)) detail = data.response?.models?.[target];
    }
    if (!detail || detail.disabled) continue;
    return typeof detail.model === "string" ? detail.model : undefined;
  }
}

// Native skills and separate planner/executor choices need structured Hub input.
export async function sendHubTurn(
  call: HubCall,
  home: string,
  selection: { model?: string; planner?: string },
  projectId: string,
  prompt: string,
  conversation: { id: string; metadata: ConversationMetadata } | undefined,
  prepareCascade: () => Promise<string>,
  onSend: () => Promise<void>,
) {
  const { executor, planners, requestedModel: coordinator, models } = await readMenu(home, call);
  const { model = "default", planner } = selection;
  const conversationId = conversation?.id;
  // send-message --as-user without --model inherits the original conversation's model.
  const inherit = !!conversationId && !planner && model === "default";
  const planModel = inherit
    ? undefined
    : planner
      ? planners.get(planner)
      : (models.get(model) ?? (await legacyModel(call, model)));
  const requestedModel = planner ? coordinator : planModel;
  if (!inherit && (!planModel || !requestedModel || (planner && !executor)))
    throw new Error("Unavailable Desktop model selection.");
  // Desktop 2.42 keeps the coordinator but uses a single agent when both roles share a model.
  const separate = !!planner && planModel !== executor;
  const cascadeConfig = inherit
    ? {}
    : {
        plannerConfig: {
          planModel,
          ...(separate ? { planExecuteConfig: { executionModel: executor } } : {}),
        },
      };
  const customAgentSpec = {
    builtinAgent: {
      defaultAgent: { isInteractive: true, surface: "AGENT_SURFACE_HUB", planExecute: separate },
    },
  };
  const items = await skillItems(call, prompt, {
    projectId,
    ...(conversation ? { conversationId: conversation.id, metadata: conversation.metadata } : {}),
    cascadeConfig,
    customAgentSpec,
  });

  const cascadeId = conversationId ?? (await prepareCascade());
  if (!conversationId) {
    const response = (await call("StartCascade", {
      cascadeId,
      requestedModel,
      source: "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
      projectEnvConfig: { projectId, defaultProjectEnvironment: {} },
    })) as { cascadeId?: string };
    if (response.cascadeId !== cascadeId) throw new Error("Desktop conversation mismatch.");
  }
  await onSend();
  const response = await call("SendUserCascadeMessage", {
    cascadeId,
    items,
    ...(inherit ? {} : { cascadeConfig, customAgentSpec }),
  });
  if (!response || typeof response !== "object" || Array.isArray(response) || "error" in response)
    throw new Error("Desktop submission was not acknowledged.");
  return { newConversation: { conversationId: cascadeId } };
}
