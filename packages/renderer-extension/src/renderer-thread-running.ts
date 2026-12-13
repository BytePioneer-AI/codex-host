const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isObjectOrFunction = (value: unknown): value is object =>
  value !== null && (typeof value === "object" || typeof value === "function");

const isRunningExecutionState = (state: unknown): boolean =>
  isRecord(state) && (state.inProgress === true || Boolean(state.activeTurnId));

function disposeIfNeeded(value: unknown): void {
  if (!isObjectOrFunction(value)) return;
  try {
    const dispose = Reflect.get(value, Symbol.dispose);
    if (typeof dispose === "function") Reflect.apply(dispose, value, []);
  } catch {
    /* Ignore cleanup errors on already-settled or broken RPC handles. */
  }
}

/** Synchronous execution-state check for legacy in-renderer native managers. */
export function readNativeManagerThreadRunning(manager: unknown, threadId: string): boolean | null {
  if (!isObjectOrFunction(manager)) return null;
  try {
    const getTurnCoordinator = Reflect.get(manager, "getTurnCoordinator");
    if (typeof getTurnCoordinator !== "function") return null;
    const coordinator: unknown = Reflect.apply(getTurnCoordinator, manager, []);
    const options = isRecord(coordinator) ? coordinator.options : null;
    const host = isRecord(options) ? options.submissionHost : null;
    if (!isRecord(host)) return null;
    let observed = false;
    if (typeof host.getActiveTurnId === "function") {
      observed = true;
      const activeTurnId: unknown = Reflect.apply(host.getActiveTurnId, host, [threadId]);
      if (typeof activeTurnId === "string" && activeTurnId.length > 0) return true;
    }
    if (typeof host.hasPendingTurnStart === "function") {
      observed = true;
      if (Reflect.apply(host.hasPendingTurnStart, host, [threadId]) === true) return true;
    }
    return observed ? false : null;
  } catch {
    return null;
  }
}

function resolveExecutionStateOwner(
  target: Pick<Window, "__codexhostRpcSteeringV1">,
  manager: unknown,
  hostId: string,
): { owner: object; method: (...args: unknown[]) => unknown } | null {
  if (isObjectOrFunction(manager)) {
    try {
      const method = Reflect.get(manager, "getThreadExecutionState");
      if (typeof method === "function") {
        return { owner: manager, method: method as (...args: unknown[]) => unknown };
      }
    } catch {
      /* Ignore unreadable manager proxy properties. */
    }
  }
  const controller = target.__codexhostRpcSteeringV1?.controller;
  if (!isObjectOrFunction(controller)) return null;
  try {
    const forHost = Reflect.get(controller, "forHost");
    if (typeof forHost !== "function") return null;
    const rpc: unknown = Reflect.apply(forHost, controller, [hostId]);
    if (!isObjectOrFunction(rpc)) return null;
    const method = Reflect.get(rpc, "getThreadExecutionState");
    if (typeof method !== "function") return null;
    return { owner: rpc, method: method as (...args: unknown[]) => unknown };
  } catch {
    return null;
  }
}

/**
 * Checks whether a Thread currently has an in-progress Turn in Codex Desktop.
 * Supports both legacy in-renderer managers (`submissionHost`) and main-process
 * RPC controllers (`getThreadExecutionState`), matching `renderer-rpc-steering`.
 */
export function readRendererThreadRunning(
  target: Pick<Window, "__codexhostRpcSteeringV1">,
  manager: unknown,
  hostId: string,
  threadId: string,
): boolean | Promise<boolean> {
  const nativeRunning = readNativeManagerThreadRunning(manager, threadId);
  if (nativeRunning !== null) return nativeRunning;

  const rpc = resolveExecutionStateOwner(target, manager, hostId);
  if (!rpc) return false;

  let pending: unknown;
  try {
    pending = Reflect.apply(rpc.method, rpc.owner, [threadId]);
  } catch {
    return false;
  }
  if (isObjectOrFunction(pending) && typeof Reflect.get(pending, "then") === "function") {
    return Promise.resolve(pending)
      .then(
        (state) => isRunningExecutionState(state),
        () => false,
      )
      .finally(() => {
        disposeIfNeeded(pending);
      });
  }
  try {
    return isRunningExecutionState(pending);
  } finally {
    disposeIfNeeded(pending);
  }
}
