/** Load Connect Devices, Remote Peers, Sync Mesh, and QR (`uqr`) only when the section opens. */
import {
  Component,
  useCallback,
  useEffect,
  useState,
  type ComponentProps,
  type ComponentType,
  type ReactNode,
} from "react";
import { Button, SettingsGroup, Skeleton } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ConnectDevicesSection } from "./ConnectDevicesSection.tsx";
import css from "./ConnectDevicesSection.module.css";

export type LazyConnectDevicesSectionProps = ComponentProps<typeof ConnectDevicesSection>;

type ConnectDevicesComponent = ComponentType<LazyConnectDevicesSectionProps>;
type SectionLoader = () => Promise<ConnectDevicesComponent>;

const AUTO_RETRY_DELAYS_MS = [250, 600] as const;

let cachedComponent: ConnectDevicesComponent | null = null;
let inflightLoad: Promise<ConnectDevicesComponent> | null = null;
let sectionLoader: SectionLoader = defaultLoadConnectDevicesSection;
let retryDelaysMs: readonly number[] = AUTO_RETRY_DELAYS_MS;

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function defaultLoadConnectDevicesSection(): Promise<ConnectDevicesComponent> {
  return import("./ConnectDevicesSection.tsx").then((mod) => mod.ConnectDevicesSection);
}

/**
 * Load the lazy Connect Devices module with transient retry and without permanently caching
 * failures (unlike `React.lazy`, which traps the section in a dead error state until reload).
 */
export async function loadConnectDevicesSectionWithRetry(
  load: SectionLoader = defaultLoadConnectDevicesSection,
  delaysMs: readonly number[] = AUTO_RETRY_DELAYS_MS,
): Promise<ConnectDevicesComponent> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= delaysMs.length; attempt += 1) {
    try {
      return await load();
    } catch (error) {
      lastError = error;
      const delay = delaysMs[attempt];
      if (delay === undefined) break;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError;
}

function loadCachedConnectDevicesSection(): Promise<ConnectDevicesComponent> {
  if (cachedComponent !== null) return Promise.resolve(cachedComponent);
  if (inflightLoad !== null) return inflightLoad;
  const task = loadConnectDevicesSectionWithRetry(sectionLoader, retryDelaysMs)
    .then((Loaded) => {
      cachedComponent = Loaded;
      return Loaded;
    })
    .finally(() => {
      if (inflightLoad === task) {
        inflightLoad = null;
      }
    });
  inflightLoad = task;
  return task;
}

/** Reset module cache and test overrides (used in unit tests). */
export function resetLazyConnectDevicesCacheForTests(options?: {
  loader?: SectionLoader;
  retryDelaysMs?: readonly number[];
}): void {
  cachedComponent = null;
  inflightLoad = null;
  sectionLoader = options?.loader ?? defaultLoadConnectDevicesSection;
  retryDelaysMs = options?.retryDelaysMs ?? AUTO_RETRY_DELAYS_MS;
}

interface SectionRenderBoundaryProps {
  readonly messagePrefix: (message: string) => string;
  readonly retryLabel: string;
  readonly onRetry: () => void;
  readonly children: ReactNode;
}

interface SectionRenderBoundaryState {
  readonly errorMessage: string | null;
}

class SectionRenderBoundary extends Component<
  SectionRenderBoundaryProps,
  SectionRenderBoundaryState
> {
  override state: SectionRenderBoundaryState = { errorMessage: null };

  static getDerivedStateFromError(error: unknown): SectionRenderBoundaryState {
    return { errorMessage: messageOf(error) };
  }

  override componentDidCatch(error: unknown): void {
    console.error("[connect-devices] section render error:", error);
  }

  override render(): ReactNode {
    if (this.state.errorMessage !== null) {
      return (
        <div role="alert" data-connect-devices-error="render" className={css.lazyError}>
          <p className={css.error}>{this.props.messagePrefix(this.state.errorMessage)}</p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              this.setState({ errorMessage: null });
              this.props.onRetry();
            }}
          >
            {this.props.retryLabel}
          </Button>
        </div>
      );
    }
    return this.props.children;
  }
}

/**
 * Lazily load Connect Devices / Remote Peers with visible loading feedback, automatic transient
 * retry, and inline error recovery so a transient chunk/network/SW failure never abdicates the
 * `settings.section` slot into an empty blank pane.
 */
export function LazyConnectDevicesSection(props: LazyConnectDevicesSectionProps): ReactNode {
  const [Loaded, setLoaded] = useState<ConnectDevicesComponent | null>(() => cachedComponent);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (Loaded !== null) return;
    let cancelled = false;
    setLoadError(null);
    void loadCachedConnectDevicesSection().then(
      (ComponentModule) => {
        if (!cancelled) setLoaded(() => ComponentModule);
      },
      (cause: unknown) => {
        if (!cancelled) setLoadError(messageOf(cause));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [Loaded, attempt]);

  const handleRetry = useCallback(() => {
    setLoadError(null);
    setAttempt((current) => current + 1);
  }, []);

  if (loadError !== null) {
    return (
      <div role="alert" data-connect-devices-error="load" className={css.lazyError}>
        <p className={css.error}>{props.t("connectDevices.loadFailed", { message: loadError })}</p>
        <Button variant="outline" size="sm" onClick={handleRetry}>
          {props.t("connection.retry")}
        </Button>
      </div>
    );
  }

  if (Loaded === null) {
    return (
      <div
        role="status"
        aria-busy="true"
        data-connect-devices-loading=""
        className={css.tabbedBody}
      >
        <span className={css.srOnly}>{props.t("connectDevices.loading")}</span>
        <SettingsGroup aria-label={props.t("connectDevices.loading")}>
          <div className={css.skeletonBody} aria-hidden="true">
            <div className={css.methodGrid}>
              <Skeleton height={58} radius="var(--dsw-radius-md)" />
              <Skeleton height={58} radius="var(--dsw-radius-md)" />
            </div>
            <div className={css.skeletonRow}>
              <Skeleton width="55%" height={14} radius="var(--dsw-radius-xs)" />
              <Skeleton width={76} height={30} radius="var(--dsw-radius-sm)" />
            </div>
          </div>
        </SettingsGroup>
        <SettingsGroup aria-label={props.t("connectDevices.loading")}>
          <div className={css.skeletonBody} aria-hidden="true">
            <div className={css.skeletonRow}>
              <Skeleton width="38%" height={12} radius="var(--dsw-radius-xs)" />
              <Skeleton width={76} height={30} radius="var(--dsw-radius-sm)" />
            </div>
          </div>
        </SettingsGroup>
      </div>
    );
  }

  return (
    <SectionRenderBoundary
      messagePrefix={(message) => props.t("connectDevices.loadFailed", { message })}
      retryLabel={props.t("connection.retry")}
      onRetry={handleRetry}
    >
      <Loaded {...props} />
    </SectionRenderBoundary>
  );
}
