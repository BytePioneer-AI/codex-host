/** Native Codex uses descriptive JSON-RPC errors for missing Threads. */
export function isOfficialThreadMissing(message: unknown): boolean {
  return (
    typeof message === "string" &&
    /no rollout found for thread id|thread not found|invalid thread id/i.test(message)
  );
}
