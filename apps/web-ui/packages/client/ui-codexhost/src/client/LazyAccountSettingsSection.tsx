/** Load Account & Sync settings section only when the section opens. */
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
import type { AccountSettingsSection } from "./AccountSettingsSection.tsx";
import css from "./AccountSettingsSection.module.css";

export type LazyAccountSettingsSectionProps = ComponentProps<typeof AccountSettingsSection>;

type AccountSettingsComponent = ComponentType<LazyAccountSettingsSectionProps>;
type SectionLoader = () => Promise<AccountSettingsComponent>;

const AUTO_RETRY_DELAYS_MS = [250, 600] as const;

let cachedComponent: AccountSettingsComponent | null = null;
let inflightLoad: Promise<AccountSettingsComponent> | null = null;

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function defaultLoadAccountSettingsSection(): Promise<AccountSettingsComponent> {
  return import("./AccountSettingsSection.tsx").then((mod) => mod.AccountSettingsSection);
}

async function loadWithRetry(
  load: SectionLoader = defaultLoadAccountSettingsSection,
  delaysMs: readonly number[] = AUTO_RETRY_DELAYS_MS,
): Promise<AccountSettingsComponent> {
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

function loadCachedAccountSettingsSection(): Promise<AccountSettingsComponent> {
  if (cachedComponent !== null) return Promise.resolve(cachedComponent);
  if (inflightLoad !== null) return inflightLoad;
  const task = loadWithRetry()
    .then((Loaded) => {
      cachedComponent = Loaded;
      return Loaded;
    })
    .finally(() => {
      if (inflightLoad === task) inflightLoad = null;
    });
  inflightLoad = task;
  return task;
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
    console.error("[account-sync] section render error:", error);
  }

  override render(): ReactNode {
    if (this.state.errorMessage !== null) {
      return (
        <div role="alert" data-account-sync-error="render" className={css.lazyError}>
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

export function LazyAccountSettingsSection(props: LazyAccountSettingsSectionProps): ReactNode {
  const [Loaded, setLoaded] = useState<AccountSettingsComponent | null>(() => cachedComponent);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (Loaded !== null) return;
    let cancelled = false;
    setLoadError(null);
    void loadCachedAccountSettingsSection().then(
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
      <div role="alert" data-account-sync-error="load" className={css.lazyError}>
        <p className={css.error}>{props.t("accountSync.loadFailed", { message: loadError })}</p>
        <Button variant="outline" size="sm" onClick={handleRetry}>
          {props.t("connection.retry")}
        </Button>
      </div>
    );
  }

  if (Loaded === null) {
    return (
      <div role="status" aria-busy="true" className={css.stack} data-account-sync-loading="">
        <span className={css.srOnly}>{props.t("accountSync.loading")}</span>
        <SettingsGroup aria-label={props.t("accountSync.loading")}>
          <div className={css.skeletonBody} aria-hidden="true">
            <div className={css.skeletonRow}>
              <Skeleton width="46%" height={16} radius="var(--dsw-radius-xs)" />
              <Skeleton width={88} height={32} radius="var(--dsw-radius-sm)" />
            </div>
            <Skeleton width="78%" height={12} radius="var(--dsw-radius-xs)" />
          </div>
        </SettingsGroup>
      </div>
    );
  }

  return (
    <SectionRenderBoundary
      messagePrefix={(message) => props.t("accountSync.loadFailed", { message })}
      retryLabel={props.t("connection.retry")}
      onRetry={handleRetry}
    >
      <Loaded {...props} />
    </SectionRenderBoundary>
  );
}
