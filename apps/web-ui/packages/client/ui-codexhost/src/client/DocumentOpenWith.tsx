/**
 * Document-preview header split button: open the previewed file in its default Host
 * application, or pick another registered application or the file's folder from the menu.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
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

/** Default first, then the remaining handlers in system order. */
function ordered(applications: readonly DocumentOpenApplication[]): DocumentOpenApplication[] {
  const preferred = applications.filter((app) => app.default);
  return [...preferred, ...applications.filter((app) => !app.default)];
}

function AppIcon({ app }: { readonly app: DocumentOpenApplication | undefined }): ReactNode {
  if (app?.icon) return <img className={css.appIcon} src={app.icon} alt="" draggable={false} />;
  return <span className={css.appIconPlaceholder} aria-hidden="true" />;
}

export function DocumentOpenWith({
  sessionId,
  absolutePath,
  listApplications,
  openPath,
  t,
}: PropsRuntime<"sidebar.right.tab.document.actions"> &
  PropsLocale<"codexhostImport"> &
  DocumentOpenWithFace): ReactNode {
  // undefined while the first query runs; an empty list after a failed or empty query.
  const [applications, setApplications] = useState<readonly DocumentOpenApplication[]>();
  const [refresh, setRefresh] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<{ seq: number; text: string } | null>(null);
  const isRemoteSession =
    sessionId.startsWith("web-remote:") || sessionId.startsWith("remote-control:");

  useEffect(() => {
    if (absolutePath === undefined || isRemoteSession) return;
    const controller = new AbortController();
    void listApplications(absolutePath, controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setApplications(result.ok ? ordered(result.value) : []);
      },
      () => {
        if (!controller.signal.aborted) setApplications([]);
      },
    );
    return () => controller.abort();
  }, [absolutePath, isRemoteSession, listApplications, refresh]);
  useEffect(() => setApplications(undefined), [absolutePath]);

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

  if (absolutePath === undefined || isRemoteSession) return null;
  // Only a handler the Host marks as default stands for the primary action; the primary
  // action itself always asks the system opener, so an unmarked default still opens.
  const preferred = applications?.find((app) => app.default);
  const reveal = () => run({ action: "reveal" }, t("file.openFolder.failed"));

  // No registered application (or no query support): keep the single folder button.
  if (applications !== undefined && applications.length === 0) {
    return (
      <>
        <Tooltip label={t("file.openWith.reveal")} side="bottom" delayMs={500}>
          <button
            type="button"
            className={css.tool}
            aria-label={t("file.openWith.reveal")}
            disabled={busy}
            onClick={reveal}
          >
            <IconFolderOpenOutlineRegular />
          </button>
        </Tooltip>
        {toast && <Toast key={toast.seq} text={toast.text} onDone={() => setToast(null)} />}
      </>
    );
  }

  const primaryLabel =
    applications === undefined
      ? t("file.openWith.loading")
      : preferred === undefined
        ? t("file.openWith.systemDefault")
        : t("file.openWith.open", { app: preferred.name });
  const items: MenuEntry[] = [
    ...(applications ?? []).map((app) => ({
      id: app.id,
      label: app.default ? t("file.openWith.default", { app: app.name }) : app.name,
      icon: <AppIcon app={app} />,
    })),
    { type: "separator", id: "\u0000separator" },
    { id: REVEAL_ID, label: t("file.openWith.reveal"), icon: <IconFolderOpenOutlineRegular /> },
  ];

  return (
    <>
      <span className={css.split} data-document-open-with>
        <Tooltip label={primaryLabel} side="bottom" delayMs={500}>
          <button
            type="button"
            className={css.primary}
            aria-label={primaryLabel}
            disabled={busy || applications === undefined}
            data-document-open-default
            onClick={() => run({}, t("file.openWith.failed"))}
          >
            {applications !== undefined && preferred === undefined ? (
              <IconShareOutlineRegular />
            ) : (
              <AppIcon app={preferred} />
            )}
          </button>
        </Tooltip>
        <Menu
          open={menuOpen}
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
          items={items}
          onSelect={(id) => {
            setMenuOpen(false);
            if (id === REVEAL_ID) reveal();
            // A picked row names its application, even the default: the system default
            // may have changed since the list was read.
            else run({ application: id }, t("file.openWith.failed"));
          }}
          onClose={() => setMenuOpen(false)}
          align="end"
          portal
          dense
        />
      </span>
      {toast && <Toast key={toast.seq} text={toast.text} onDone={() => setToast(null)} />}
    </>
  );
}
