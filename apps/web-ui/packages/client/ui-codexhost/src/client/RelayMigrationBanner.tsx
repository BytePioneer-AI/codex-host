/**
 * Zero-QR phone/browser jump banner shown when CodexHost is opened over a legacy Relay v1 URL
 * (NOT inside `window.__CODEXHOST_RELAY_V2__` or direct LAN/Tailscale/loopback origins) and Relay v2 is ready.
 */
import { useEffect, useState, type ReactNode } from "react";
import {
  Button,
  IconCloseOutlineRegular,
  IconRightUpOutlineRegular,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { WebAccessState } from "@codexhost/shared-contracts";
import { accessTokenApi, readWebAccessAuth } from "./api.ts";
import {
  getLastRelayV2Ready,
  isLegacyRelayV1Hostname,
  isLoopbackHostname,
  resolveRelayV2JumpTarget,
  shouldSkipRelayMigrationProbe,
  subscribeRelayV2Ready,
  type RelayV2ReadyNotification,
} from "./relay-migration-events.ts";
import { isNativeShell } from "./shell-notifications.ts";
import css from "./RelayMigrationBanner.module.css";

interface SharedRemoteAccessProbe {
  authAuthenticated: boolean;
  authLocal: boolean;
  relay?: WebAccessState["relay"] | undefined;
  secret?: string | undefined;
}

let cachedProbe: SharedRemoteAccessProbe | null = null;
let inflightProbe: Promise<SharedRemoteAccessProbe | null> | null = null;

function dismissStorageKey(hostId: string): string {
  return `codexhost:relay-v2-jump-dismissed:${hostId}`;
}

function isDismissedInSession(hostId: string): boolean {
  try {
    return (
      typeof sessionStorage !== "undefined" &&
      sessionStorage.getItem(dismissStorageKey(hostId)) === "1"
    );
  } catch {
    return false;
  }
}

function markDismissedInSession(hostId: string): void {
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.setItem(dismissStorageKey(hostId), "1");
    }
  } catch {
    // Ignore restricted storage environments.
  }
}

/** Reset cached probe state (used in tests). */
export function resetRelayMigrationBannerCache(): void {
  cachedProbe = null;
  inflightProbe = null;
}

async function loadRemoteAccessProbe(): Promise<SharedRemoteAccessProbe | null> {
  if (cachedProbe !== null) return cachedProbe;
  if (inflightProbe !== null) return inflightProbe;
  inflightProbe = (async () => {
    try {
      const controller = new AbortController();
      const auth = await readWebAccessAuth(controller.signal);
      if (!auth.authenticated) {
        return { authAuthenticated: false, authLocal: auth.local };
      }
      const hostname = typeof window !== "undefined" ? window.location.hostname : "";
      if (auth.local && !isLegacyRelayV1Hostname(hostname)) {
        return { authAuthenticated: true, authLocal: true };
      }
      const access = await accessTokenApi.get();
      const probe: SharedRemoteAccessProbe = {
        authAuthenticated: auth.authenticated,
        authLocal: auth.local,
        relay: access.relay,
        secret: access.secret,
      };
      cachedProbe = probe;
      return probe;
    } catch {
      return null;
    } finally {
      inflightProbe = null;
    }
  })();
  return inflightProbe;
}

export function RelayMigrationBanner({
  t,
  variant = "bar",
  accessState,
  navigate,
}: PropsLocale<"codexhostImport"> & {
  readonly variant?: "bar" | "inline" | undefined;
  /** Optional already-loaded `WebAccessState` (e.g. from `ConnectDevicesSection`) to avoid extra fetches. */
  readonly accessState?: WebAccessState | undefined;
  /** Injectable navigation callback for unit tests; defaults to `window.location.href = url`. */
  readonly navigate?: ((url: string) => void) | undefined;
}): ReactNode {
  const hostname = typeof window !== "undefined" ? window.location.hostname : "";
  const isV2Shell = typeof window !== "undefined" && window.__CODEXHOST_RELAY_V2__ !== undefined;
  const nativeShell =
    isNativeShell() ||
    (typeof window !== "undefined" && window.__codexhostAndroidHostSwitcher !== undefined);
  const skipNetworkProbe = shouldSkipRelayMigrationProbe({
    hostname,
    isRelayV2Shell: isV2Shell,
    isNativeShell: nativeShell,
  });

  const [probe, setProbe] = useState<SharedRemoteAccessProbe | null>(cachedProbe);
  const [pushedReady, setPushedReady] = useState<RelayV2ReadyNotification | null>(
    getLastRelayV2Ready,
  );
  const [dismissedHostId, setDismissedHostId] = useState<string | null>(null);

  useEffect(() => {
    if (skipNetworkProbe) return;
    let cancelled = false;
    void loadRemoteAccessProbe().then((loaded) => {
      if (!cancelled && loaded !== null) setProbe(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [skipNetworkProbe]);

  useEffect(() => {
    if (skipNetworkProbe) return;
    return subscribeRelayV2Ready((notification) => {
      setPushedReady(notification);
    });
  }, [skipNetworkProbe]);

  const effectiveRelay = accessState?.relay ?? probe?.relay;
  const effectiveSecret = accessState?.secret ?? probe?.secret;
  const target = resolveRelayV2JumpTarget({
    hostname,
    isRelayV2Shell: isV2Shell,
    isNativeShell: nativeShell,
    authAuthenticated: probe?.authAuthenticated ?? accessState !== undefined,
    authLocal: probe?.authLocal ?? isLoopbackHostname(hostname),
    relay: effectiveRelay,
    secret: effectiveSecret,
    pushedV2Ready: pushedReady,
  });

  if (target === null) return null;
  if (dismissedHostId === target.hostId || isDismissedInSession(target.hostId)) return null;

  const handleJump = (): void => {
    if (navigate) {
      navigate(target.v2Link);
    } else {
      window.location.href = target.v2Link;
    }
  };

  const handleDismiss = (): void => {
    markDismissedInSession(target.hostId);
    setDismissedHostId(target.hostId);
  };

  return (
    <div
      className={variant === "inline" ? `${css.banner} ${css.inline}` : css.banner}
      role="status"
      data-relay-v2-jump-banner=""
      data-variant={variant}
    >
      <div className={css.leading}>
        <span className={css.indicator} aria-hidden="true" />
        <div className={css.copy}>
          <span className={css.title}>{t("connectDevices.relay.jumpBanner.title")}</span>
          <span className={css.tip}>{t("connectDevices.relay.jumpBanner.tip")}</span>
        </div>
      </div>
      <div className={css.actions}>
        <Button variant="primary" size="sm" className={css.jumpButton} onClick={handleJump}>
          <span>{t("connectDevices.relay.jumpBanner.cta")}</span>
          <IconRightUpOutlineRegular size={13} />
        </Button>
        <button
          type="button"
          className={css.dismiss}
          aria-label={t("connectDevices.relay.jumpBanner.dismiss")}
          onClick={handleDismiss}
        >
          <IconCloseOutlineRegular size={14} />
        </button>
      </div>
    </div>
  );
}
