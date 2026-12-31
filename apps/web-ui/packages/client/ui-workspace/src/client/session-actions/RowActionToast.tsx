/**
 * The `shell.overlay` entry for Workspace and Session notices.
 * One notice is visible at a time; a parent rerender does not extend its hold.
 */
import { IconWarningOutlineRegular, Toast } from "@deepseek-ai/dsh-client-ui-primitives";
import { assertNever } from "@deepseek-ai/dsh-util-values";
import type { RowToastProps, RowToastState } from "../contract/slots.ts";

/**
 * Hold for the notices that take longer to read than a one-line warning: the
 * actionable archived notice (two buttons to react to) and a refused Session
 * creation, which quotes the Host's reason.
 */
const LONG_TOAST_HOLD_MS = 6000;

/**
 * Render the current notice: the archived and stopped-and-archived notices
 * with their undo action — plus the show-archived action while archived rows
 * are hidden — on a 6 s hold, a refused Session creation with the Host's
 * reason on the same hold, or a plain warning for a failed pin, an archived
 * row that was clicked, or default Workspace creation.
 * @param props - the notice hook, the shared viewing store, the notice dismissal, the two archived-notice actions, and the locale seat.
 * @returns the notice on display, or null.
 */
export function RowActionToast({
  useToast,
  useStore,
  dismissToast,
  undoArchive,
  showArchived,
  revealCreatedSection,
  t,
}: RowToastProps) {
  const toast = useToast((current) => current);
  const archivedRowsVisible = useStore(
    (state) => (state.archivedFilter ?? "default") !== "default",
  );
  if (toast === null) return null;
  if (toast.kind === "archived" || toast.kind === "stoppedAndArchived") {
    const { sessionId } = toast;
    return (
      <Toast
        key={`toast-${String(toast.seq)}`}
        text={
          toast.failedChildren
            ? t("archive.children.partial", { n: toast.failedChildren })
            : t(toast.kind === "archived" ? "toast.archived" : "toast.stoppedAndArchived")
        }
        {...(toast.failedChildren
          ? { icon: <IconWarningOutlineRegular /> }
          : { tone: "success" as const })}
        holdMs={LONG_TOAST_HOLD_MS}
        actions={[
          {
            label: t("toast.archivedUndo"),
            onClick: () => {
              dismissToast();
              undoArchive(sessionId);
            },
          },
          ...(archivedRowsVisible
            ? []
            : [
                {
                  prefix: t("toast.archivedOr"),
                  label: t("toast.archivedFilter"),
                  onClick: () => {
                    dismissToast();
                    showArchived();
                  },
                },
              ]),
        ]}
        onDone={dismissToast}
      />
    );
  }
  if (toast.kind === "deleted") {
    return (
      <Toast
        key={`toast-${String(toast.seq)}`}
        text={
          toast.failedChildren
            ? t("delete.session.children.partial", { n: toast.failedChildren })
            : t("toast.deleted")
        }
        {...(toast.failedChildren
          ? { icon: <IconWarningOutlineRegular />, holdMs: LONG_TOAST_HOLD_MS }
          : { tone: "success" as const })}
        onDone={dismissToast}
      />
    );
  }
  if (toast.kind === "sectionCreatedHidden") {
    const { name, reason } = toast;
    const textKey =
      reason === "remoteHost"
        ? "toast.sectionCreatedHiddenRemote"
        : reason === "archivedOnly"
          ? "toast.sectionCreatedHiddenArchivedOnly"
          : "toast.sectionCreatedHiddenView";
    const actionKey =
      reason === "remoteHost"
        ? "toast.sectionCreatedSwitchAll"
        : reason === "archivedOnly"
          ? "toast.sectionCreatedLeaveArchivedOnly"
          : "toast.sectionCreatedResetView";
    return (
      <Toast
        key={`toast-${String(toast.seq)}`}
        text={t(textKey, { name })}
        tone="success"
        holdMs={LONG_TOAST_HOLD_MS}
        actions={[
          {
            label: t(actionKey),
            onClick: () => {
              dismissToast();
              revealCreatedSection(reason);
            },
          },
        ]}
        onDone={dismissToast}
      />
    );
  }
  if (
    toast.kind === "folderOpenFailed" ||
    toast.kind === "createFailed" ||
    toast.kind === "forkFailed"
  ) {
    const text =
      toast.kind === "folderOpenFailed"
        ? t("toast.folderOpenFailed", { folder: toast.folder, message: toast.message })
        : t(toast.kind === "forkFailed" ? "toast.forkFailed" : "toast.createFailed", {
            message: toast.message,
          });
    return (
      <Toast
        key={`toast-${String(toast.seq)}`}
        text={text}
        icon={<IconWarningOutlineRegular />}
        holdMs={LONG_TOAST_HOLD_MS}
        onDone={dismissToast}
      />
    );
  }
  return (
    <Toast
      key={`toast-${String(toast.seq)}`}
      text={plainNoticeText(toast, t)}
      {...(toast.kind === "workingDirectoryCopied" ||
      toast.kind === "projectLinkCopied" ||
      toast.kind === "threadAttached"
        ? { tone: "success" as const }
        : { icon: <IconWarningOutlineRegular /> })}
      onDone={dismissToast}
    />
  );
}

/** The copy of one plain warning, keyed by the notice kind the union closes over. */
function plainNoticeText(
  toast: Exclude<
    RowToastState,
    {
      kind:
        | "archived"
        | "stoppedAndArchived"
        | "deleted"
        | "createFailed"
        | "folderOpenFailed"
        | "forkFailed"
        | "sectionCreatedHidden";
    }
  >,
  t: RowToastProps["t"],
): string {
  switch (toast.kind) {
    case "archiveFailed":
      return t("toast.archiveFailed", { message: toast.message });
    case "unarchiveFailed":
      return t("toast.unarchiveFailed", { message: toast.message });
    case "deleteFailed":
      return t("toast.deleteFailed", { message: toast.message });
    case "pinReorderFailed":
      return t("toast.pinReorderFailed");
    case "pinFailed":
      return t("toast.pinFailed", { message: toast.message });
    case "unpinFailed":
      return t("toast.unpinFailed", { message: toast.message });
    case "defaultWorkspaceFailed":
      return t("defaultWorkspace.failed");
    case "archivedNotOpenable":
      return t("toast.archivedNotOpenable");
    case "projectLinkCopied":
      return t("toast.projectLinkCopied");
    case "projectLinkCopyFailed":
      return t("toast.projectLinkCopyFailed");
    case "sessionLinkCopied":
      return t("toast.sessionLinkCopied");
    case "sessionLinkCopyFailed":
      return t("toast.sessionLinkCopyFailed");
    case "workingDirectoryCopied":
      return t("toast.workingDirectoryCopied");
    case "workingDirectoryCopyFailed":
      return t("toast.workingDirectoryCopyFailed");
    case "openWorkspaceDirectoryFailed":
      return t("toast.openFolderFailed", {
        message: t(
          toast.reason === "missing"
            ? "toast.openFolderReasonMissing"
            : toast.reason === "unavailable"
              ? "toast.openFolderReasonUnavailable"
              : "toast.openFolderReasonFailed",
        ),
      });
    case "sectionSyncPending":
      return t("toast.sectionSyncPending");
    case "sectionMoveUnknown":
      return t("section.outcomeUnknown");
    case "sectionMoveFailed":
      return t("toast.sectionMoveFailed", { message: toast.message });
    case "threadAttached":
      return t("toast.threadAttached");
    case "threadAttachFailed":
      switch (toast.reason) {
        case "cycle":
          return t("toast.threadAttachCycle");
        case "peerForbidden":
          return t("toast.threadAttachPeerForbidden");
        case "unsupported":
          return t("toast.threadAttachUnsupported");
        default:
          return t("toast.threadAttachFailed");
      }
    case "projectMoveFailed":
      switch (toast.stage) {
        case "unavailable":
          return t("project.unavailable");
        case "section":
          return t("toast.projectMoveIncomplete", { message: toast.message });
        case "unknown":
          return t("toast.projectMoveUnknown");
        default:
          return t("toast.projectMoveFailed", { message: toast.message });
      }
    case "recentVisitsStorageFailed":
      return t("recent.cache.error");
    /* v8 ignore next 2 -- closed-union backstop; only reached if a notice kind is forged */
    default:
      return assertNever(toast);
  }
}
