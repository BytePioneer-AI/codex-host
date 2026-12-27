/**
 * Module-scoped SWR cache + single-flight deduplicator for `VoiceConfigSnapshot`.
 * Avoids flashing a blocking loading banner or stalling the General Settings form on revisit.
 */
import type { VoiceConfigSnapshot } from "@codexhost/shared-contracts";

let cachedVoiceConfig: VoiceConfigSnapshot | null = null;
let inFlightVoiceConfig: Promise<VoiceConfigSnapshot> | null = null;

export function getCachedVoiceConfig(): VoiceConfigSnapshot | null {
  return cachedVoiceConfig;
}

export function setCachedVoiceConfig(snapshot: VoiceConfigSnapshot): void {
  cachedVoiceConfig = snapshot;
}

export function clearCachedVoiceConfig(): void {
  cachedVoiceConfig = null;
  inFlightVoiceConfig = null;
}

export function fetchVoiceConfigSwr(
  fetcher: () => Promise<VoiceConfigSnapshot>,
): Promise<VoiceConfigSnapshot> {
  if (inFlightVoiceConfig) return inFlightVoiceConfig;
  const request = Promise.resolve()
    .then(fetcher)
    .then((snapshot) => {
      cachedVoiceConfig = snapshot;
      return snapshot;
    })
    .finally(() => {
      if (inFlightVoiceConfig === request) {
        inFlightVoiceConfig = null;
      }
    });
  inFlightVoiceConfig = request;
  return request;
}
