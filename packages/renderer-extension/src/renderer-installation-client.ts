import {
  CODEX_INSTALLATION_METHOD,
  CODEX_INSTALLATION_START_METHOD,
  CODEX_INSTALLATION_STATUS_METHOD,
  HARNESS_INSTALLATION_MUTATION_TIMEOUT_MS,
  HARNESS_INSTALLATION_START_METHOD,
  HARNESS_INSTALLATION_STATUS_METHOD,
  codexInstallationParamsSchema,
  codexInstallationStateSchema,
  codexInstallationTaskSchema,
  harnessInstallationParamsSchema,
  harnessInstallationTaskSchema,
  type CodexInstallationParams,
  type CodexInstallationState,
  type HarnessInstallationParams,
  type HarnessInstallationState,
} from "@codexhost/shared-contracts";
import {
  isUnsupportedMethod,
  RendererMethodUnavailableError,
  type RendererRequestOptions,
} from "./renderer-request-sender.js";

/** Native request capacity is held only while submitting or reading a task. */
export async function runRendererInstallation(
  send: (method: string, params: unknown, options?: RendererRequestOptions) => Promise<unknown>,
  input: HarnessInstallationParams,
): Promise<HarnessInstallationState> {
  const params = harnessInstallationParamsSchema.parse(input);
  const options: RendererRequestOptions = { priority: "background", timeoutMs: 15_000 };
  let task = harnessInstallationTaskSchema.parse(
    await send(HARNESS_INSTALLATION_START_METHOD, params, options),
  );
  const taskId = task.taskId;
  while (task.status === "running") {
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 500));
    task = harnessInstallationTaskSchema.parse(
      await send(HARNESS_INSTALLATION_STATUS_METHOD, { taskId }, options),
    );
    if (task.taskId !== taskId) throw new Error("Harness installation task identity changed");
  }
  if (task.status === "failed")
    throw Object.assign(new Error(task.error.message), {
      code: task.error.code,
      ...(task.error.reason ? { reason: task.error.reason } : {}),
      ...(task.error.detail ? { detail: task.error.detail } : {}),
      ...(task.error.manualUpdateCommand
        ? { manualUpdateCommand: task.error.manualUpdateCommand }
        : {}),
    });
  return task.result;
}

/** Runs Codex CLI version check directly, and long-running npm install/update via Host task polling. */
export async function runRendererCodexInstallation(
  send: (method: string, params: unknown, options?: RendererRequestOptions) => Promise<unknown>,
  input: CodexInstallationParams,
): Promise<CodexInstallationState> {
  const params = codexInstallationParamsSchema.parse(input);
  const options: RendererRequestOptions = { priority: "background", timeoutMs: 15_000 };
  if (params.action === "check") {
    return codexInstallationStateSchema.parse(
      await send(CODEX_INSTALLATION_METHOD, params, options),
    );
  }
  let task;
  try {
    task = codexInstallationTaskSchema.parse(
      await send(CODEX_INSTALLATION_START_METHOD, params, options),
    );
  } catch (error) {
    if (
      error instanceof RendererMethodUnavailableError ||
      isUnsupportedMethod(error, CODEX_INSTALLATION_START_METHOD)
    ) {
      return codexInstallationStateSchema.parse(
        await send(CODEX_INSTALLATION_METHOD, params, {
          priority: "background",
          timeoutMs: HARNESS_INSTALLATION_MUTATION_TIMEOUT_MS,
        }),
      );
    }
    throw error;
  }
  const taskId = task.taskId;
  while (task.status === "running") {
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 500));
    task = codexInstallationTaskSchema.parse(
      await send(CODEX_INSTALLATION_STATUS_METHOD, { taskId }, options),
    );
    if (task.taskId !== taskId) throw new Error("Codex installation task identity changed");
  }
  if (task.status === "failed") {
    throw Object.assign(new Error(task.error.message), {
      code: task.error.code,
      ...(task.error.reason ? { reason: task.error.reason } : {}),
      ...(task.error.detail ? { detail: task.error.detail } : {}),
      ...(task.error.manualUpdateCommand
        ? { manualUpdateCommand: task.error.manualUpdateCommand }
        : {}),
    });
  }
  return task.result;
}
