import { useState } from "react";
import { Ellipsis } from "lucide-react";
import {
  Button,
  IconTrashOutlineRegular,
  Menu,
  Modal,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { RelatedThreadSummary } from "@codexhost/shared-contracts";
import type { SideChatViewerProps } from "./SideChatViewer.tsx";
import { RelatedThreadsApiError } from "./related-threads-api.ts";
import css from "./RelatedThreadViewer.module.css";

export function SideChatActions({
  item,
  store,
  t,
}: Pick<SideChatViewerProps, "store" | "t"> & { item: RelatedThreadSummary }) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const blocked =
    item.status === "running"
      ? t("sidechat.deleteActive")
      : item.status === "unknown"
        ? t("sidechat.deleteUnknown")
        : null;
  const close = () => {
    if (!pending) setConfirming(false);
  };
  const remove = async () => {
    if (pending || blocked) return;
    setPending(true);
    setError(null);
    try {
      await store.deleteSideChat(item);
      setConfirming(false);
    } catch (reason) {
      setError(
        reason instanceof RelatedThreadsApiError && reason.code === "related-thread/not-idle"
          ? t("sidechat.deleteUnknown")
          : reason instanceof Error
            ? reason.message
            : String(reason),
      );
    } finally {
      setPending(false);
    }
  };
  return (
    <>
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
          setOpen(false);
          setError(null);
          setConfirming(true);
        }}
        anchor={
          <button
            type="button"
            className={css.sideChatMore}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={t("sidechat.more", { title: item.title })}
            onClick={() => setOpen((v) => !v)}
          >
            <Ellipsis size={16} strokeWidth={1.7} />
          </button>
        }
      />
      {confirming && (
        <Modal
          open
          phoneSidebar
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
      )}
    </>
  );
}
