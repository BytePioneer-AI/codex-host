import type { ExternalRendererAgent } from "../agent-selection-state.js";
import type { RendererConnectionDiagnostics } from "./connections-page.js";

/** Refresh one Harness without re-inspecting every other Harness on the Host. */
export function refreshHarnessConnection(
  diagnostics: RendererConnectionDiagnostics | null | undefined,
  hostId: string,
  agent: ExternalRendererAgent,
  credentialAccess?: "retry",
): Promise<void> {
  if (!diagnostics) return Promise.resolve();
  if (diagnostics.refreshHarness) {
    return diagnostics.refreshHarness(hostId, agent, credentialAccess);
  }
  return diagnostics.refresh(hostId, credentialAccess, agent);
}
