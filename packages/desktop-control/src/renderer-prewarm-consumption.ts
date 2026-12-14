import { applyRendererDraftRole, type RendererDraftRole } from "./renderer-draft-role.js";

/** Bind draft creation and isolate its cwd-keyed pool.
 * Each invocation captures its route and prewarm consumption check before native
 * preparation awaits.
 * Self-contained because the controller embeds this installer in the Renderer.
 */
export function isolateRendererPrewarmConsumption(
  manager: unknown,
  discardExternal: (threadId: string) => void,
  applyDraftRole = applyRendererDraftRole,
) {
  const record = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object";
  if (!record(manager) || !record(manager.threadCreation)) return null;
  const creation = manager.threadCreation;
  const originalStart = manager.startConversation;
  const original = creation.createConversation;
  const params = creation.params;
  if (typeof originalStart !== "function" || typeof original !== "function" || !record(params))
    return null;
  const prototype: unknown = Object.getPrototypeOf(creation);
  if (!record(prototype) || typeof prototype.constructor !== "function") return null;
  // An invocation view is safe only for the reviewed params-only native class.
  // In particular, a class with private instance fields cannot use that view.
  if (
    Object.keys(creation).some((key) => key !== "params" && typeof creation[key] !== "function") ||
    /#[A-Za-z_$]/u.test(Function.prototype.toString.call(prototype.constructor))
  )
    return null;
  const pool = params.prewarmedThreadManager;
  if (
    !record(pool) ||
    typeof pool.hasPrewarmedThread !== "function" ||
    typeof pool.consumePrewarmedThread !== "function" ||
    typeof pool.deletePrewarmedThread !== "function"
  )
    return null;
  const consume = pool.consumePrewarmedThread;
  const hasPrewarm = pool.hasPrewarmedThread;
  const draftRoutes = new Map<
    string,
    { draftId: string; model: string | null; role: RendererDraftRole | null }
  >();
  const draftIdentity = Symbol("codexhost draft creation");
  // A marker (even on a native copy) expires with this particular selection's route.
  const activeRoute = (marker: unknown) => {
    if (!record(marker) || typeof marker.draftId !== "string") return undefined;
    const route = draftRoutes.get(marker.draftId);
    return route === marker ? route : undefined;
  };
  const external = (model: unknown): model is string =>
    typeof model === "string" && model.startsWith("codexhost/");
  const setDraft = (
    draftId: string,
    model: string | null,
    role: RendererDraftRole | null,
    creationModes: readonly Record<string, unknown>[],
  ): void => {
    if (!model && !role) {
      draftRoutes.delete(draftId);
      return;
    }
    if (!draftId.startsWith("client-new-thread:") || (model !== null && !external(model)))
      throw new Error("Draft route is missing its client Thread identity or carrier");
    const route = draftRoutes.get(draftId) ?? { draftId, model, role };
    const toMark = creationModes.filter((mode) => {
      const marker = Object.getOwnPropertyDescriptor(mode, draftIdentity);
      if (marker?.value === route) return false;
      if (marker ? activeRoute(marker.value) || !marker.configurable : !Object.isExtensible(mode))
        throw new Error("Native creation mode cannot be marked for this draft");
      return true;
    });
    // Symbols survive the shallow copies used by native background submission.
    for (const mode of toMark)
      Object.defineProperty(mode, draftIdentity, {
        configurable: true,
        enumerable: true,
        value: route,
      });
    route.model = model;
    route.role = role;
    draftRoutes.set(draftId, route);
  };
  const routedStart = function (
    this: unknown,
    input: unknown,
    options: unknown,
    ...args: unknown[]
  ) {
    const draftId = record(options) ? options.clientThreadId : null;
    const mode = record(input) && record(input.collaborationMode) ? input.collaborationMode : null;
    const route =
      (typeof draftId === "string" ? draftRoutes.get(draftId) : undefined) ??
      (mode ? activeRoute(Reflect.get(mode, draftIdentity)) : undefined);
    const role = route?.role;
    const nativeModel = mode && record(mode.settings) ? mode.settings.model : null;
    const model = route?.model;
    if (!model || external(nativeModel)) {
      const routed = role && record(input) ? applyDraftRole(input, role) : input;
      return originalStart.call(this, routed, options, ...args);
    }
    if (
      !record(input) ||
      !record(input.collaborationMode) ||
      !record(input.collaborationMode.settings)
    )
      throw new Error("External draft creation is missing its native Model settings");
    // Capture this draft's route before native preparation awaits. Codex reserve
    // fallback is Account-wide and cannot select the owner of an external Thread.
    const routed = {
      ...input,
      collaborationMode: {
        ...input.collaborationMode,
        settings: { ...input.collaborationMode.settings, model },
      },
    };
    return originalStart.call(this, role ? applyDraftRole(routed, role) : routed, options, ...args);
  };
  const wrapped = function (this: unknown, input: unknown, ...args: unknown[]) {
    const mode = record(input) && record(input.collaborationMode) ? input.collaborationMode : null;
    const expected = mode && record(mode.settings) ? mode.settings.model : null;
    const assignment = record(input) ? input.projectAssignment : null;
    const projectId = record(assignment) ? (assignment.projectId ?? null) : null;
    const config = record(input) ? input.config : null;
    const roleCreation = record(config) && typeof config.codexhostRoleSlug === "string";
    const scopedPool = Object.create(pool) as Record<string, unknown>;
    scopedPool.hasPrewarmedThread = (...parameters: unknown[]) =>
      !roleCreation && hasPrewarm.apply(pool, parameters);
    scopedPool.consumePrewarmedThread = async (...consumeArgs: unknown[]) => {
      if (roleCreation) return null;
      const warmed: unknown = await consume.apply(pool, consumeArgs);
      if (!record(warmed) || !record(warmed.response)) return warmed;
      const response = warmed.response;
      if (!external(expected) && !external(response.model)) return warmed;
      const thread = response.thread;
      if (
        external(expected) &&
        expected === response.model &&
        record(thread) &&
        (thread.projectId ?? null) === projectId
      )
        return warmed;
      if (record(thread) && typeof thread.id === "string") {
        const threadId = thread.id;
        if (external(response.model)) discardExternal(threadId);
        else
          void Promise.resolve()
            .then(() => (pool.deletePrewarmedThread as (id: string) => unknown)(threadId))
            .catch(() => undefined);
      }
      return null;
    };
    // The reviewed native ThreadCreation class owns only `params`. Its methods
    // continue to register the real conversation through those native callbacks.
    const invocation = Object.create(creation) as Record<string, unknown>;
    invocation.params = { ...params, prewarmedThreadManager: scopedPool };
    return original.call(invocation, input, ...args);
  };
  creation.createConversation = wrapped;
  manager.startConversation = routedStart;
  return {
    selectRole(
      draftId: string,
      role: RendererDraftRole | null,
      creationModes: readonly Record<string, unknown>[] = [],
    ): void {
      setDraft(draftId, draftRoutes.get(draftId)?.model ?? null, role, creationModes);
    },
    selectDraft(
      draftId: string | undefined,
      model: string | null,
      creationModes: readonly Record<string, unknown>[] = [],
    ): void {
      if (draftId !== undefined) {
        setDraft(draftId, model, draftRoutes.get(draftId)?.role ?? null, creationModes);
      } else if (model === null) {
        for (const [id, route] of draftRoutes) setDraft(id, null, route.role, []);
      }
    },
    dispose() {
      draftRoutes.clear();
      if (manager.startConversation === routedStart) manager.startConversation = originalStart;
      if (creation.createConversation === wrapped) creation.createConversation = original;
    },
  };
}
