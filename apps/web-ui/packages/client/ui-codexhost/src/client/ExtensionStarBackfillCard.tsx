/**
 * One-time, non-blocking card on the Plugins page that offers to star the GitHub repositories of
 * plugins installed before the install-time Star prompt existed. The Host decides whether it shows
 * and records that it was shown, so it never appears again whatever the user picks.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { StarIcon } from "@hugeicons/core-free-icons";
import { Button, IconCloseOutlineRegular, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import css from "./ExtensionStarBackfillCard.module.css";

type Props = PropsLocale<"codexhostImport"> & {
  /** Installed plugin repositories not starred yet; the card renders only when this is > 0. */
  readonly count: number;
  /** Called once when the card is first rendered, so the Host records it as shown. */
  readonly onShown: () => void;
  readonly onClose: () => void;
  /** Stars the pending repositories and reports the outcome; the card closes afterwards. */
  readonly onStar: () => Promise<void>;
};

export function ExtensionStarBackfillCard({
  t,
  count,
  onShown,
  onClose,
  onStar,
}: Props): ReactNode {
  const [starring, setStarring] = useState(false);
  const visible = count > 0;
  const reportedRef = useRef(false);
  const latest = useRef({ onShown, onClose, starring });
  latest.current = { onShown, onClose, starring };

  useEffect(() => {
    if (!visible || reportedRef.current) return;
    reportedRef.current = true;
    latest.current.onShown();
  }, [visible]);

  // The card never takes focus, so listen page-wide. Window listeners run after the document ones
  // that menus and modals use, so an Escape they already handled (preventDefault) is skipped.
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || latest.current.starring) return;
      latest.current.onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [visible]);

  if (!visible) return null;

  const handleStar = async (): Promise<void> => {
    if (starring) return;
    setStarring(true);
    try {
      await onStar();
    } finally {
      setStarring(false);
    }
  };

  return (
    <section
      className={css.card}
      role="dialog"
      aria-modal="false"
      aria-labelledby="extension-star-backfill-title"
      data-extension-star-backfill
    >
      <div className={css.header}>
        <span className={css.icon} aria-hidden="true">
          <UiIcon icon={StarIcon} size={16} />
        </span>
        <h2 id="extension-star-backfill-title" className={css.title}>
          {t("extensions.starBackfill.title")}
        </h2>
        <button
          type="button"
          className={css.close}
          aria-label={t("extensions.close")}
          disabled={starring}
          onClick={onClose}
        >
          <IconCloseOutlineRegular size={16} />
        </button>
      </div>
      <p className={css.description}>
        {t(
          count === 1
            ? "extensions.starBackfill.descriptionOne"
            : "extensions.starBackfill.description",
          { count },
        )}
      </p>
      <div className={css.actions}>
        <Button variant="outline" size="sm" disabled={starring} onClick={onClose}>
          {t("extensions.starBackfill.dismiss")}
        </Button>
        <Button
          variant="tinted"
          size="sm"
          disabled={starring}
          aria-busy={starring}
          icon={<UiIcon icon={StarIcon} size={14} />}
          onClick={() => void handleStar()}
        >
          {t(starring ? "extensions.starBackfill.starring" : "extensions.starBackfill.star")}
        </Button>
      </div>
    </section>
  );
}
