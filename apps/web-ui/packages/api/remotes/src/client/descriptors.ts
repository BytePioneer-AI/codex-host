/**
 * Lightweight browser-side Remote method descriptors without generated Zod AST.
 *
 * The Host Gateway owns all Zod wire validation through each package's
 * `typert.host.js` / `generated/remote.js`. On the browser side,
 * `ClientRemoteService` only reads routing metadata (namespace, method,
 * parameters, scope, cancellation, mode, uplink) plus optional binary result
 * decoders, so keeping these descriptors free of `zod` avoids bundling and
 * instantiating thousands of unused schemas during first paint.
 */

import type {
  InvocationDescriptor,
  InvocationParameterDescriptor,
  TypertCodec,
  TypertRemoteContribution,
  TypertSchema,
} from "@deepseek-ai/dsh-typert-protocol";

const CLIENT_JSON_SCHEMA: TypertSchema = {
  parse: (value: unknown) => value,
};

const createClientJsonSchema = (): TypertSchema => CLIENT_JSON_SCHEMA;

const CLIENT_JSON_CODEC: TypertCodec = {
  mode: "strict",
  typeSymbol: "client-json",
  create: createClientJsonSchema,
};

type ClientParamSpec =
  | string
  | {
      readonly name: string;
      readonly wire?: string;
      readonly lookup?: string;
      readonly optional?: true;
    };

interface ClientMethodSpec {
  readonly namespace: string;
  readonly method: string;
  readonly service: string;
  readonly implementation?: string;
  readonly stream?: true;
  readonly cancel?: true;
  readonly uplink?: true;
  readonly scope?: { readonly context: string; readonly wire: string };
  readonly params?: readonly ClientParamSpec[];
  readonly decode?: (value: unknown) => unknown;
}

const AGENT_SCOPE = { context: "agent", wire: "agentId" } as const;
const AGENT_LOOKUP: ClientParamSpec = { name: "agent", wire: "agentId", lookup: "agent" };
const WORKSPACE_FILE_SCOPE_LOOKUP: ClientParamSpec = {
  name: "workspaceFileScope",
  wire: "workspaceFileScopeId",
  lookup: "workspaceFileScope",
};

function toParameter(spec: ClientParamSpec): InvocationParameterDescriptor {
  if (typeof spec === "string") {
    return { name: spec, wire: spec, source: "json", codec: CLIENT_JSON_CODEC };
  }
  const wire = spec.wire ?? spec.name;
  if (spec.lookup !== undefined) {
    return {
      name: spec.name,
      wire,
      source: "lookup",
      lookup: spec.lookup,
      codec: CLIENT_JSON_CODEC,
    };
  }
  return {
    name: spec.name,
    wire,
    source: "json",
    codec: CLIENT_JSON_CODEC,
    ...(spec.optional === true ? { acceptsUndefined: true } : {}),
  };
}

function defineClientRemote(
  packageName: string,
  methods: readonly ClientMethodSpec[],
): TypertRemoteContribution {
  const descriptors: InvocationDescriptor[] = methods.map((spec) => {
    const result: TypertCodec =
      spec.decode === undefined
        ? CLIENT_JSON_CODEC
        : {
            mode: "strict",
            typeSymbol: `${packageName}#${spec.namespace}/${spec.method}:result`,
            create: createClientJsonSchema,
            decode: spec.decode,
          };
    return {
      id: `${packageName}#${spec.namespace}/${spec.method}`,
      service: spec.service,
      namespace: spec.namespace,
      method: spec.method,
      ...(spec.implementation === undefined ? {} : { implementation: spec.implementation }),
      ...(spec.stream === true ? { mode: "stream" as const } : {}),
      invocation: { kind: "direct" as const },
      ...(spec.scope === undefined ? {} : { scope: spec.scope }),
      parameters: (spec.params ?? []).map(toParameter),
      ...(spec.uplink === true ? { uplink: { codec: CLIENT_JSON_CODEC } } : {}),
      ...(spec.cancel === true ? { cancellation: { parameter: "signal" as const } } : {}),
      result,
    };
  });
  return { package: packageName, descriptors };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Runtime binary result decoder for `workspaceFiles/readBytes`, strictly
 * equivalent to the generated `WorkspaceFileBytes` Zod schema without importing `zod`.
 */
export function decodeWorkspaceFileBytes(value: unknown): {
  readonly offset: number;
  readonly data: Uint8Array;
  readonly eof: boolean;
  readonly absolutePath: string;
  readonly version: string;
  readonly bytes?: number;
} {
  if (!isPlainObject(value)) {
    throw new TypeError("workspaceFiles/readBytes: expected object result");
  }
  const { offset, data, eof, absolutePath, version, bytes } = value;
  if (
    !isFiniteNumber(offset) ||
    !(data instanceof Uint8Array) ||
    typeof eof !== "boolean" ||
    typeof absolutePath !== "string" ||
    typeof version !== "string" ||
    (bytes !== undefined && !isFiniteNumber(bytes))
  ) {
    throw new TypeError("workspaceFiles/readBytes: invalid binary result payload");
  }
  return bytes === undefined
    ? { offset, data, eof, absolutePath, version }
    : { offset, data, eof, absolutePath, version, bytes };
}

const commandsRemote = defineClientRemote("@deepseek-ai/dsh-commands", [
  {
    namespace: "commands",
    method: "execute",
    service: "commands",
    scope: AGENT_SCOPE,
    cancel: true,
    params: [AGENT_LOOKUP, "line", "submittedAttachments"],
  },
  {
    namespace: "commands",
    method: "list",
    service: "commands",
    scope: AGENT_SCOPE,
    params: [AGENT_LOOKUP],
  },
]);

const settingsControllerRemote = defineClientRemote("@deepseek-ai/dsh-api-settings-controller", [
  {
    namespace: "credentials",
    method: "describe",
    service: "credentialsController",
    params: ["refs"],
  },
  {
    namespace: "credentials",
    method: "set",
    service: "credentialsController",
    params: ["ref", "value"],
  },
  {
    namespace: "credentials",
    method: "unset",
    service: "credentialsController",
    params: ["ref"],
  },
  { namespace: "settings", method: "describe", service: "settingsController" },
  {
    namespace: "settings",
    method: "mutate",
    service: "settingsController",
    params: ["ns", "ops", { name: "expectedRevision", optional: true }],
  },
  {
    namespace: "settings",
    method: "openSettingsDocument",
    service: "settingsController",
    cancel: true,
  },
  {
    namespace: "settings",
    method: "replace",
    service: "settingsController",
    params: ["ns", "section", { name: "expectedRevision", optional: true }],
  },
  {
    namespace: "settings",
    method: "update",
    service: "settingsController",
    params: ["ns", "patch", { name: "expectedRevision", optional: true }],
  },
]);

const llmRemote = defineClientRemote("@deepseek-ai/dsh-llm", [
  {
    namespace: "llm",
    method: "discoverModels",
    service: "llm",
    implementation: "remoteDiscoverModels",
    cancel: true,
    params: ["settingsNs", "request"],
  },
  { namespace: "llm", method: "listConfigurableProviders", service: "llm" },
  { namespace: "llm", method: "listProviders", service: "llm" },
]);

const fileUploadsRemote = defineClientRemote("@deepseek-ai/dsh-client-file-upload", [
  {
    namespace: "fileUploads",
    method: "upload",
    service: "fileUploads",
    scope: AGENT_SCOPE,
    cancel: true,
    params: [AGENT_LOOKUP, "request"],
  },
]);

const permissionPresetsRemote = defineClientRemote("@deepseek-ai/dsh-permission-presets", [
  { namespace: "permissionPresets", method: "catalog", service: "permissionPresets" },
]);

const subagentsRemote = defineClientRemote("@deepseek-ai/dsh-subagent", [
  {
    namespace: "subagents",
    method: "interruptByParent",
    service: "subagents",
    params: ["childSessionId", "parentSessionId", "mode"],
  },
  {
    namespace: "subagents",
    method: "prompt",
    service: "subagents",
    cancel: true,
    params: ["request"],
  },
]);

const sessionRemote = defineClientRemote("@deepseek-ai/dsh-api-session-controller", [
  {
    namespace: "fileReferences",
    method: "list",
    service: "sessionFileReferences",
    scope: AGENT_SCOPE,
    cancel: true,
    params: [AGENT_LOOKUP, "query"],
  },
  {
    namespace: "session",
    method: "attachment",
    service: "sessionController",
    params: ["request"],
  },
  { namespace: "session", method: "cancel", service: "sessionController", params: ["request"] },
  { namespace: "session", method: "canOpenWorkspacePath", service: "sessionController" },
  {
    namespace: "session",
    method: "control",
    service: "sessionController",
    stream: true,
    cancel: true,
  },
  { namespace: "session", method: "create", service: "sessionController", params: ["request"] },
  {
    namespace: "session",
    method: "follow",
    service: "sessionController",
    stream: true,
    cancel: true,
    params: ["request"],
  },
  { namespace: "session", method: "fork", service: "sessionController", params: ["request"] },
  { namespace: "session", method: "initializeDefaultModel", service: "sessionController" },
  {
    namespace: "session",
    method: "list",
    service: "sessionController",
    cancel: true,
    params: ["_request"],
  },
  {
    namespace: "session",
    method: "modelCatalog",
    service: "sessionController",
    params: [{ name: "request", optional: true }],
  },
  {
    namespace: "session",
    method: "openWorkspacePath",
    service: "sessionController",
    cancel: true,
    params: ["request"],
  },
  {
    namespace: "session",
    method: "page",
    service: "sessionController",
    cancel: true,
    params: ["request"],
  },
  {
    namespace: "session",
    method: "projections",
    service: "sessionController",
    cancel: true,
    params: ["request"],
  },
  {
    namespace: "session",
    method: "prompt",
    service: "sessionController",
    cancel: true,
    params: ["request"],
  },
  { namespace: "session", method: "rename", service: "sessionController", params: ["request"] },
  {
    namespace: "session",
    method: "search",
    service: "sessionController",
    cancel: true,
    params: ["request"],
  },
  {
    namespace: "session",
    method: "selectModel",
    service: "sessionController",
    params: ["request"],
  },
  {
    namespace: "session",
    method: "toolOutput",
    service: "sessionController",
    params: ["request"],
  },
  {
    namespace: "session",
    method: "updateQueue",
    service: "sessionController",
    params: ["request"],
  },
  {
    namespace: "session",
    method: "workspacePathApplications",
    service: "sessionController",
    cancel: true,
    params: ["request"],
  },
  {
    namespace: "skills",
    method: "list",
    service: "sessionSkillCatalog",
    cancel: true,
    params: ["request"],
  },
]);

const workspaceRemote = defineClientRemote("@deepseek-ai/dsh-api-workspace-controller", [
  {
    namespace: "directoryPicker",
    method: "createDirectory",
    service: "directoryPickerController",
    params: ["path", "name"],
  },
  {
    namespace: "directoryPicker",
    method: "list",
    service: "directoryPickerController",
    cancel: true,
    params: [{ name: "path", optional: true }],
  },
  {
    namespace: "directoryPicker",
    method: "pick",
    service: "directoryPickerController",
    cancel: true,
  },
  {
    namespace: "workspace",
    method: "archiveSession",
    service: "workspaceController",
    params: ["request"],
  },
  { namespace: "workspace", method: "create", service: "workspaceController", params: ["request"] },
  {
    namespace: "workspace",
    method: "createThreadSection",
    service: "workspaceController",
    params: ["request"],
  },
  { namespace: "workspace", method: "delete", service: "workspaceController", params: ["request"] },
  {
    namespace: "workspace",
    method: "deleteSession",
    service: "workspaceController",
    params: ["request"],
  },
  {
    namespace: "workspace",
    method: "deleteThreadSection",
    service: "workspaceController",
    params: ["request"],
  },
  {
    namespace: "workspace",
    method: "follow",
    service: "workspaceController",
    stream: true,
    cancel: true,
    params: [{ name: "threadSectionsV1", optional: true }],
  },
  {
    namespace: "workspace",
    method: "initializeDefault",
    service: "workspaceController",
    cancel: true,
  },
  {
    namespace: "workspace",
    method: "insertBefore",
    service: "workspaceController",
    params: ["request"],
  },
  {
    namespace: "workspace",
    method: "insertSessionBefore",
    service: "workspaceController",
    params: ["request"],
  },
  {
    namespace: "workspace",
    method: "moveSessionToSection",
    service: "workspaceController",
    params: ["request"],
  },
  {
    namespace: "workspace",
    method: "moveWorkspaceToSection",
    service: "workspaceController",
    params: ["request"],
  },
  {
    namespace: "workspace",
    method: "openDirectory",
    service: "workspaceController",
    params: ["request"],
  },
  {
    namespace: "workspace",
    method: "pinSession",
    service: "workspaceController",
    params: ["request"],
  },
  {
    namespace: "workspace",
    method: "reorderPinnedSession",
    service: "workspaceController",
    params: ["request"],
  },
  { namespace: "workspace", method: "rename", service: "workspaceController", params: ["request"] },
  {
    namespace: "workspace",
    method: "setDraftSection",
    service: "workspaceController",
    params: ["request"],
  },
  {
    namespace: "workspace",
    method: "setWorkspacePinned",
    service: "workspaceController",
    params: ["request"],
  },
  {
    namespace: "workspace",
    method: "unarchiveSession",
    service: "workspaceController",
    params: ["request"],
  },
  {
    namespace: "workspace",
    method: "unpinSession",
    service: "workspaceController",
    params: ["request"],
  },
  {
    namespace: "workspace",
    method: "updateThreadSection",
    service: "workspaceController",
    params: ["request"],
  },
]);

const workspaceFilesRemote = defineClientRemote("@deepseek-ai/dsh-api-workspace-files", [
  {
    namespace: "workspaceFiles",
    method: "changes",
    service: "workspaceFiles",
    stream: true,
    cancel: true,
    params: [WORKSPACE_FILE_SCOPE_LOOKUP, "path"],
  },
  {
    namespace: "workspaceFiles",
    method: "list",
    service: "workspaceFiles",
    cancel: true,
    params: [WORKSPACE_FILE_SCOPE_LOOKUP, "path"],
  },
  {
    namespace: "workspaceFiles",
    method: "read",
    service: "workspaceFiles",
    cancel: true,
    params: [WORKSPACE_FILE_SCOPE_LOOKUP, "path", "range"],
  },
  {
    namespace: "workspaceFiles",
    method: "readBytes",
    service: "workspaceFiles",
    cancel: true,
    params: [WORKSPACE_FILE_SCOPE_LOOKUP, "path", "options"],
    decode: decodeWorkspaceFileBytes,
  },
  {
    namespace: "workspaceFiles",
    method: "stat",
    service: "workspaceFiles",
    cancel: true,
    params: [WORKSPACE_FILE_SCOPE_LOOKUP, "path"],
  },
]);

const userQuestionsRemote = defineClientRemote("@deepseek-ai/dsh-user-questions", [
  {
    namespace: "userQuestions",
    method: "answer",
    service: "userQuestions",
    scope: AGENT_SCOPE,
    params: [AGENT_LOOKUP, "callId", "answer"],
  },
  {
    namespace: "userQuestions",
    method: "attachWait",
    service: "userQuestions",
    stream: true,
    scope: AGENT_SCOPE,
    cancel: true,
    params: [AGENT_LOOKUP, "callId"],
  },
]);

/**
 * Eagerly mounted lightweight client Remote contributions.
 *
 * Non-first-paint namespaces (`terminal` and `officeToPdf`) are deferred to
 * their owning lazy sidebar plugins (`@deepseek-ai/dsh-api-terminal-controller`
 * and `@deepseek-ai/dsh-api-workspace-files`). `workspaceFiles` and `subagents`
 * stay eager because Tier-0 plugins (`ui-chat`, `ui-codexhost`, and
 * `api-session-controller`) inject them at boot, and both carry zero Zod AST.
 */
export const EAGER_CLIENT_REMOTE_CONTRIBUTIONS: readonly TypertRemoteContribution[] = [
  commandsRemote,
  settingsControllerRemote,
  llmRemote,
  fileUploadsRemote,
  permissionPresetsRemote,
  subagentsRemote,
  sessionRemote,
  workspaceRemote,
  workspaceFilesRemote,
  userQuestionsRemote,
];
