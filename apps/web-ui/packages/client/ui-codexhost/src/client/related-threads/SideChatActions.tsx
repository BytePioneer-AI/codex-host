import { useRef, useState } from "react";
import { MenuDotsIcon } from "@solar-icons/react/linear";
import {
  Button,
  IconTrashOutlineRegular,
  Menu,
  Modal,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { RelatedThreadSummary } from "@codexhost/shared-contracts";
import type { SideChatViewerProps } from "./SideChatViewer.tsx";
import { RelatedThreadsApiError } from "./related-threads-api.ts";
import css from "./RelatedThreadViewer.module.css";

export function SideChatActions({
  item,
  onDelete,
  t,
}: Pick<SideChatViewerProps, "t"> & {
  item: RelatedThreadSummary;
  onDelete: (item: RelatedThreadSummary) => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <Menu
      open={open}
      onClose={() => setOpen(false)}
      portal
      compact
      align="end"
      side="bottom"
      items={[
        {
          id: "delete",
          label: t("sidechat.delete"),
          danger: true,
          icon: <IconTrashOutlineRegular size={16} />,
        },
      ]}
      onSelect={() => {
        // Give the modal a stable return target before the menu item unmounts.
        trigger.current?.focus({ preventScroll: true });
        setOpen(false);
        onDelete(item);
      }}
      anchor={
        <button
          ref={trigger}
          type="button"
          className={css.sideChatMore}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={t("sidechat.more", { title: item.title })}
          onClick={() => setOpen((v) => !v)}
        >
          <UiIcon icon={MenuDotsIcon} size={16} />
        </button>
      }
    />
  );
}

export function SideChatDeleteDialog({
  item,
  store,
  t,
  onClose,
  onDeleted,
}: Pick<SideChatViewerProps, "store" | "t"> & {
  item: RelatedThreadSummary;
  onClose: () => void;
  onDeleted?: (childId: string) => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const blocked =
    item.status === "running"
      ? t("sidechat.deleteActive")
      : item.status === "unknown"
        ? t("sidechat.deleteUnknown")
        : null;
  const close = () => {
    if (!pending) onClose();
  };
  const remove = async () => {
    if (pending || blocked) return;
    setPending(true);
    setError(null);
    try {
      await store.deleteSideChat(item);
      onDeleted?.(item.childId);
      onClose();
    } catch (reason) {
      const code = reason instanceof RelatedThreadsApiError ? reason.code : null;
      if (code === "side-chat/guard-unavailable") setError(t("sidechat.updateHost"));
      else if (code === "side-chat/busy") setError(t("sidechat.resolveQueue"));
      else if (code === "related-thread/not-idle") setError(t("sidechat.deleteUnknown"));
      else setError(t("sidechat.deleteFailed"));
    } finally {
      setPending(false);
    }
  };
  return (
    <Modal
      open
      phoneSidebar
      dismissible={!pending}
      onClose={close}
      closeLabel={t("sidechat.cancel")}
      title={t("sidechat.deleteTitle", { title: item.title })}
      description={t(
        item.harnessId === "codex" ? "sidechat.deleteCodex" : "sidechat.deleteExternal",
      )}
      footer={
        <>
          <Button variant="outline" disabled={pending} onClick={close}>
            {t("sidechat.cancel")}
          </Button>
          <Button
            variant="primary"
            className={css.deleteSideChat}
            disabled={pending || !!blocked}
            onClick={() => void remove()}
          >
            {t("sidechat.confirmDelete")}
          </Button>
        </>
      }
    >
      {(blocked || error) && (
        <div role="alert" className={css.sideChatDeleteError}>
          {blocked ?? error}
        </div>
      )}
    </Modal>
  );
}
