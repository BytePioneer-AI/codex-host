/** Empty-tab sign-in import offer and address-bar single-site sign-in chip. */
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ArrowRight01Icon, Key01Icon } from "@hugeicons/core-free-icons";
import { Button, Tooltip, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  SidebarBrowserCookieImportBridge,
  SidebarBrowserCookieOffer,
  SidebarBrowserImportSourcesResult,
  SidebarCookieBrowserSource,
} from "../tauri/bridge.ts";
import { pickPreferredBrowserSource, shortBrowserLabel } from "./cookie-import-helpers.ts";
import { BrowserIcon, type CookieImportTranslator } from "./CookieImportParts.tsx";
import css from "./Browser.module.css";

const ICON_STROKE = 1.7;

interface SourcesCacheEntry {
  result?: SidebarBrowserImportSourcesResult;
  inFlight?: Promise<SidebarBrowserImportSourcesResult>;
}

interface ImportedCountCacheEntry {
  version: number;
  count?: number;
  inFlight?: Promise<number>;
}

const sourcesCache = new WeakMap<SidebarBrowserCookieImportBridge, SourcesCacheEntry>();
const importedCountCache = new WeakMap<SidebarBrowserCookieImportBridge, ImportedCountCacheEntry>();

function getCachedSources(
  bridge: SidebarBrowserCookieImportBridge,
): readonly SidebarCookieBrowserSource[] | null {
  return sourcesCache.get(bridge)?.result?.sources ?? null;
}

function getCachedImportedCount(
  bridge: SidebarBrowserCookieImportBridge,
  refreshVersion: number,
): number | null {
  const entry = importedCountCache.get(bridge);
  if (entry === undefined || entry.version !== refreshVersion || entry.count === undefined) {
    return null;
  }
  return entry.count;
}

function loadSourcesCached(
  bridge: SidebarBrowserCookieImportBridge,
): Promise<SidebarBrowserImportSourcesResult> {
  const existing = sourcesCache.get(bridge);
  if (existing?.result !== undefined) return Promise.resolve(existing.result);
  if (existing?.inFlight !== undefined) return existing.inFlight;
  const entry: SourcesCacheEntry = existing ?? {};
  const promise = bridge
    .listSources()
    .then((result) => {
      entry.result = result;
      entry.inFlight = undefined;
      return result;
    })
    .catch((error: unknown) => {
      entry.inFlight = undefined;
      throw error;
    });
  entry.inFlight = promise;
  sourcesCache.set(bridge, entry);
  return promise;
}

function loadImportedCountCached(
  bridge: SidebarBrowserCookieImportBridge,
  refreshVersion: number,
): Promise<number> {
  const existing = importedCountCache.get(bridge);
  if (existing !== undefined && existing.version === refreshVersion) {
    if (existing.count !== undefined) return Promise.resolve(existing.count);
    if (existing.inFlight !== undefined) return existing.inFlight;
  }
  const entry: ImportedCountCacheEntry = { version: refreshVersion };
  const promise = bridge
    .listImported()
    .then((records) => {
      if (importedCountCache.get(bridge) === entry) {
        entry.count = records.length;
        entry.inFlight = undefined;
      }
      return records.length;
    })
    .catch((error: unknown) => {
      if (importedCountCache.get(bridge) === entry) {
        entry.inFlight = undefined;
      }
      throw error;
    });
  entry.inFlight = promise;
  importedCountCache.set(bridge, entry);
  return promise;
}

function parseHttpOrigin(rawUrl: string | undefined): string | undefined {
  if (rawUrl === undefined || rawUrl.trim() === "") return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export interface BrowserEmptySignInOfferProps {
  readonly bridge: SidebarBrowserCookieImportBridge;
  readonly refreshVersion: number;
  readonly onOpenModal: (initialView?: "wizard" | "imported") => void;
  readonly t: CookieImportTranslator;
}

/**
 * Contextual sign-in import prompt displayed below the empty-tab hint.
 * Uses zero-Keychain discovery only and stays silent when no local browsers are present.
 */
export function BrowserEmptySignInOffer({
  bridge,
  refreshVersion,
  onOpenModal,
  t,
}: BrowserEmptySignInOfferProps): ReactNode {
  const [sources, setSources] = useState<readonly SidebarCookieBrowserSource[] | null>(() =>
    getCachedSources(bridge),
  );
  const [importedCount, setImportedCount] = useState<number | null>(() =>
    getCachedImportedCount(bridge, refreshVersion),
  );

  useEffect(() => {
    let cancelled = false;
    void Promise.all([loadSourcesCached(bridge), loadImportedCountCached(bridge, refreshVersion)])
      .then(([sourcesResult, count]) => {
        if (cancelled) return;
        setSources(sourcesResult.sources);
        setImportedCount(count);
      })
      .catch(() => {
        if (cancelled) return;
        setSources(null);
      });
    return () => {
      cancelled = true;
    };
  }, [bridge, refreshVersion]);

  if (sources === null || importedCount === null || sources.length === 0) {
    return null;
  }

  if (importedCount >= 1) {
    return (
      <div className={css.emptyOfferWrap}>
        <Button
          variant="outline"
          size="sm"
          className={css.emptyOfferBtn}
          icon={<UiIcon icon={Key01Icon} size={13} strokeWidth={ICON_STROKE} aria-hidden="true" />}
          onClick={() => {
            onOpenModal("imported");
          }}
        >
          <span className={css.emptyOfferBtnText}>
            {t("cookieImport.emptyOffer.manage", { count: String(importedCount) })}
          </span>
        </Button>
      </div>
    );
  }

  const preferred = pickPreferredBrowserSource(sources);
  if (preferred !== undefined && preferred.available && preferred.profiles.length > 0) {
    const browser = shortBrowserLabel(preferred.label);
    const title = t("cookieImport.emptyOffer.title", { browser });
    const description = t("cookieImport.emptyOffer.description", { browser });
    return (
      <div className={css.emptyOfferWrap}>
        <button
          type="button"
          className={css.offerCard}
          onClick={() => {
            onOpenModal("wizard");
          }}
        >
          <span className={css.offerIconSlot} aria-hidden="true">
            <BrowserIcon iconDataUrl={preferred.iconDataUrl} size={22} fallback="key" />
          </span>
          <span className={css.offerCopy}>
            <span className={css.offerTitle} title={title}>
              {title}
            </span>
            <span className={css.offerDesc} title={description}>
              {description}
            </span>
          </span>
          <UiIcon
            icon={ArrowRight01Icon}
            size={15}
            strokeWidth={ICON_STROKE}
            className={css.offerArrow}
            aria-hidden="true"
          />
        </button>
      </div>
    );
  }

  return (
    <div className={css.emptyOfferWrap}>
      <Button
        variant="outline"
        size="sm"
        className={css.emptyOfferBtn}
        icon={<UiIcon icon={Key01Icon} size={13} strokeWidth={ICON_STROKE} aria-hidden="true" />}
        onClick={() => {
          onOpenModal("wizard");
        }}
      >
        <span className={css.emptyOfferBtnText}>{t("cookieImport.emptyOffer.unavailable")}</span>
      </Button>
    </div>
  );
}

export interface AddressBarSignInChipProps {
  readonly bridge: SidebarBrowserCookieImportBridge | undefined;
  readonly url: string | undefined;
  readonly unknown: boolean;
  readonly refreshVersion: number;
  readonly onOpenOffer: (offer: SidebarBrowserCookieOffer) => void;
  readonly t: CookieImportTranslator;
}

/**
 * Inline address-bar pill offering one-click single-site sign-in import when the active page
 * is not yet signed in inside the sidebar browser but has cookies in a local browser.
 */
export function AddressBarSignInChip({
  bridge,
  url,
  unknown,
  refreshVersion,
  onOpenOffer,
  t,
}: AddressBarSignInChipProps): ReactNode {
  const [offer, setOffer] = useState<SidebarBrowserCookieOffer | null>(null);
  const prevOriginRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    const findOffer = bridge?.findOffer;
    const origin = unknown ? undefined : parseHttpOrigin(url);
    if (findOffer === undefined || origin === undefined || url === undefined) {
      prevOriginRef.current = undefined;
      setOffer(null);
      return;
    }
    if (prevOriginRef.current !== origin) {
      setOffer(null);
    }
    prevOriginRef.current = origin;

    let cancelled = false;
    void findOffer(url)
      .then((result) => {
        if (!cancelled) setOffer(result);
      })
      .catch(() => {
        if (!cancelled) setOffer(null);
      });
    return () => {
      cancelled = true;
    };
  }, [bridge, url, unknown, refreshVersion]);

  if (offer === null) return null;

  const browser = shortBrowserLabel(offer.browserLabel);
  const profile = offer.profileName.trim();
  const tooltipLabel =
    profile !== ""
      ? t("cookieImport.chip.tooltip", { browser, profile, site: offer.site })
      : t("cookieImport.chip.tooltipNoProfile", { browser, site: offer.site });
  const label = t("cookieImport.chip.label", { browser });

  return (
    <div className={css.signInChipWrap}>
      <Tooltip label={tooltipLabel} side="bottom" delayMs={400}>
        <button
          type="button"
          className={css.signInChip}
          aria-label={tooltipLabel}
          onClick={() => {
            onOpenOffer(offer);
          }}
        >
          <BrowserIcon
            iconDataUrl={offer.iconDataUrl}
            size={13}
            fallback="key"
            className={css.signInChipIcon}
          />
          <span className={css.signInChipLabel}>{label}</span>
        </button>
      </Tooltip>
    </div>
  );
}
