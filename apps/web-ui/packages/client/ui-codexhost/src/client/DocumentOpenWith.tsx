/**
 * Document-preview header split button: open the previewed file in its default Host
 * application, or pick another registered application, open its folder, or save a copy.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconChevronDownOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconShareOutlineRegular,
  Menu,
  Toast,
  Tooltip,
  type MenuEntry,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { DocumentDownload, useFileDownloadState } from "./DocumentDownload.tsx";
import { isActiveDownloadPhase } from "./workspace-download-model.ts";
import type { WorkspaceDownloadManager } from "./workspace-downloads.ts";
import css from "./DocumentOpenWith.module.css";

/** One registered Host application, as `session.workspacePathApplications` reports it. */
export interface DocumentOpenApplication {
  readonly id: string;
  readonly name: string;
  readonly default: boolean;
  readonly icon: string | null;
}

type RemoteOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly message: string } };

export interface DocumentOpenWithFace {
  readonly downloads: WorkspaceDownloadManager;
  readonly listApplications: (
    path: string,
    signal: AbortSignal,
  ) => Promise<RemoteOutcome<readonly DocumentOpenApplication[]>>;
  readonly openPath: (request: {
    readonly sessionId: string;
    readonly path: string;
    readonly action?: "reveal";
    readonly application?: string;
  }) => Promise<RemoteOutcome<unknown>>;
}

const REVEAL_ID = "\u0000reveal";
const SAVE_AS_ID = "\u0000save-as";

/** Default first, then the remaining handlers in system order. */
function ordered(applications: readonly DocumentOpenApplication[]): DocumentOpenApplication[] {
  const preferred = applications.filter((app) => app.default);
  return [...preferred, ...applications.filter((app) => !app.default)];
}

function AppIcon({
  app,
  size = "button",
}: {
  readonly app: DocumentOpenApplication | undefined;
  readonly size?: "button" | "menu";
}): ReactNode {
  const iconClass = size === "menu" ? css.menuAppIcon : css.appIcon;
  const placeholderClass = size === "menu" ? css.menuAppIconPlaceholder : css.appIconPlaceholder;
  if (app?.icon) return <img className={iconClass} src={app.icon} alt="" draggable={false} />;
  return <span className={placeholderClass} aria-hidden="true" />;
}

export function DocumentOpenWith({
  filePath,
  sessionId,
  absolutePath,
  sizeBytes,
  downloads,
  listApplications,
  openPath,
  t,
}: PropsRuntime<"sidebar.right.tab.document.actions"> &
  PropsLocale<"codexhostImport"> &
  DocumentOpenWithFace): ReactNode {
  // undefined while the first query runs for the current path; an empty list after a failed or empty query.
  const [applicationsState, setApplicationsState] = useState<{
    readonly path: string | undefined;
    readonly list: readonly DocumentOpenApplication[] | undefined;
  }>({ path: absolutePath, list: undefined });
  const [refresh, setRefresh] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<{ seq: number; text: string } | null>(null);
  const splitRef = useRef<HTMLSpanElement | null>(null);
  const isRemoteSession =
    sessionId.startsWith("web-remote:") || sessionId.startsWith("remote-control:");
  const { item: downloadItem, recentlyDone } = useFileDownloadState(downloads, sessionId, filePath);
  const downloadActive = downloadItem !== undefined && isActiveDownloadPhase(downloadItem.phase);

  const applications = applicationsState.path === absolutePath ? applicationsState.list : undefined;

  useEffect(() => {
    setMenuOpen(false);
  }, [absolutePath]);

  useEffect(() => {
    if (absolutePath === undefined || isRemoteSession) return;
    const controller = new AbortController();
    void listApplications(absolutePath, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        setApplicationsState((prev) => {
          if (result.ok) return { path: absolutePath, list: ordered(result.value) };
          // Keep the previously loaded list if an on-open refresh fails transiently.
          if (prev.path === absolutePath && prev.list !== undefined) return prev;
          return { path: absolutePath, list: [] };
        });
      },
      () => {
        if (controller.signal.aborted) return;
        setApplicationsState((prev) => {
          if (prev.path === absolutePath && prev.list !== undefined) return prev;
          return { path: absolutePath, list: [] };
        });
      },
    );
    return () => controller.abort();
  }, [absolutePath, isRemoteSession, listApplications, refresh]);

  const getSplitRect = useCallback(() => splitRef.current?.getBoundingClientRect() ?? null, []);

  const run = useCallback(
    (request: { action?: "reveal"; application?: string }, failure: string) => {
      if (absolutePath === undefined) return;
      setBusy(true);
      void openPath({ sessionId, path: absolutePath, ...request })
        .then(
          (result) => (result.ok ? undefined : result.error.message),
          (error: unknown) => (error instanceof Error ? error.message : ""),
        )
        .then((message) => {
          if (message !== undefined)
            setToast((prev) => ({
              seq: (prev?.seq ?? 0) + 1,
              text: message ? `${failure} ${message}` : failure,
            }));
          setBusy(false);
        });
    },
    [absolutePath, openPath, sessionId],
  );

  const triggerDownload = useCallback(() => {
    if (downloadActive && downloadItem) {
      downloads.focusItem(downloadItem.id);
      return;
    }
    downloads.start({
      sessionId,
      filePath,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    });
  }, [downloadActive, downloadItem, downloads, filePath, sessionId, sizeBytes]);

  const downloadControl = (
    <DocumentDownload
      filePath={filePath}
      sessionId={sessionId}
      {...(absolutePath !== undefined ? { absolutePath } : {})}
      {...(sizeBytes !== undefined ? { sizeBytes } : {})}
      downloads={downloads}
      t={t}
    />
  );

  // Remote sessions and unresolved paths keep the standalone download button.
  if (absolutePath === undefined || isRemoteSession) return downloadControl;

  // Only a handler the Host marks as default stands for the primary action; the primary
  // action itself always asks the system opener, so an unmarked default still opens.
  const preferred = applications?.find((app) => app.default);
  const reveal = () => run({ action: "reveal" }, t("file.openFolder.failed"));

  // No registered application (or no query support, e.g. Linux / relay): keep folder + download buttons.
  if (applications !== undefined && applications.length === 0) {
    return (
      <>
        <Tooltip label={t("file.openFolder")} side="bottom" delayMs={500}>
          <button
            type="button"
            className={css.tool}
            aria-label={t("file.openFolder")}
            disabled={busy}
            onClick={reveal}
          >
            <IconFolderOpenOutlineRegular />
          </button>
        </Tooltip>
        {downloadControl}
        {toast && <Toast key={toast.seq} text={toast.text} onDone={() => setToast(null)} />}
      </>
    );
  }

  const primaryTooltip =
    applications === undefined
      ? t("file.openWith.loading")
      : preferred === undefined
        ? t("file.openWith.systemDefault")
        : t("file.openWith.open", { app: preferred.name });

  const appItems: MenuEntry[] = (applications ?? []).map((app) => ({
    id: app.id,
    label: app.name,
    icon: <AppIcon app={app} size="menu" />,
  }));

  const footerItems: MenuEntry[] = [
    { id: REVEAL_ID, label: t("file.openFolder") },
    { id: SAVE_AS_ID, label: t("file.openWith.saveAs") },
  ];

  return (
    <>
      {(downloadActive || recentlyDone) && downloadControl}
      <span
        ref={splitRef}
        className={css.split}
        data-document-open-with
        data-open={menuOpen ? "true" : undefined}
      >
        <Tooltip label={primaryTooltip} side="bottom" delayMs={500}>
          <button
            type="button"
            className={css.primary}
            aria-label={primaryTooltip}
            disabled={busy || applications === undefined}
            data-document-open-default
            onClick={() => run({}, t("file.openWith.failed"))}
          >
            {applications !== undefined && preferred === undefined ? (
              <IconShareOutlineRegular className={css.fallbackIcon} />
            ) : (
              <AppIcon app={preferred} />
            )}
            <span className={css.primaryLabel}>{t("file.openWith.label")}</span>
          </button>
        </Tooltip>
        <Menu
          open={menuOpen}
          className={css.menuAnchor}
          listClassName={css.menu}
          getAnchorRect={getSplitRect}
          anchor={
            <button
              type="button"
              className={css.chevron}
              aria-label={t("file.openWith.more")}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              disabled={busy}
              data-document-open-with-menu
              onClick={() => {
                if (!menuOpen) setRefresh((value) => value + 1);
                setMenuOpen((value) => !value);
              }}
            >
              <IconChevronDownOutlineRegular />
            </button>
          }
          items={appItems}
          footer={footerItems}
          onSelect={(id) => {
            setMenuOpen(false);
            if (id === REVEAL_ID) reveal();
            else if (id === SAVE_AS_ID) triggerDownload();
            // A picked row names its application, even the default: the system default
            // may have changed since the list was read.
            else run({ application: id }, t("file.openWith.failed"));
          }}
          onClose={() => setMenuOpen(false)}
          align="end"
          portal
        />
      </span>
      {toast && <Toast key={toast.seq} text={toast.text} onDone={() => setToast(null)} />}
    </>
  );
}
