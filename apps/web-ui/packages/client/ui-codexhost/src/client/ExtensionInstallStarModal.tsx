/**
 * Lightweight install-time confirmation modal shown before installing a Marketplace or GitHub
 * plugin when local `gh` is logged in, the user hasn't saved a preference ("ask"), and the target
 * repository isn't already starred.
 */
import { useEffect, useState, type ReactNode } from "react";
import { Button, Checkbox, Modal } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import css from "./ExtensionInstallStarModal.module.css";

function StarOutlineIcon({ size = 16 }: { readonly size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polygon points="12 2.75 14.95 8.73 21.55 9.69 16.77 14.35 17.9 20.92 12 17.82 6.1 20.92 7.23 14.35 2.45 9.69 9.05 8.73 12 2.75" />
    </svg>
  );
}

export interface ExtensionInstallStarPromptTarget {
  readonly displayName: string;
  readonly repository: string;
}

type Props = PropsLocale<"codexhostImport"> & {
  readonly target: ExtensionInstallStarPromptTarget | null;
  readonly onClose: () => void;
  readonly onChoose: (choice: {
    readonly star: boolean;
    readonly remember: boolean;
  }) => Promise<void>;
};

export function ExtensionInstallStarModal({ t, target, onClose, onChoose }: Props): ReactNode {
  const [remember, setRemember] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!target) return;
    setRemember(false);
    setSaving(false);
    setError(null);
  }, [target]);

  const handleSelect = async (star: boolean): Promise<void> => {
    if (saving || !target) return;
    setSaving(true);
    setError(null);
    try {
      await onChoose({ star, remember });
    } catch {
      setSaving(false);
      setError(t("extensions.starPrompt.saveFailed"));
    }
  };

  return (
    <Modal
      open={target !== null}
      onClose={() => {
        if (!saving) onClose();
      }}
      title={t("extensions.starPrompt.title")}
      closeLabel={t("extensions.close")}
      className={css.dialog}
      contentClassName={css.content}
      footer={
        <div className={css.footer}>
          <Button variant="outline" disabled={saving} onClick={() => void handleSelect(false)}>
            {t("extensions.starPrompt.installOnly")}
          </Button>
          <Button
            variant="primary"
            data-modal-autofocus
            disabled={saving}
            aria-busy={saving}
            onClick={() => void handleSelect(true)}
          >
            <span className={css.primaryLabel}>
              <StarOutlineIcon size={14} />
              <span>{t("extensions.starPrompt.installAndStar")}</span>
            </span>
          </Button>
        </div>
      }
    >
      {target && (
        <div className={css.body} data-extension-install-star-modal>
          <div className={css.targetCard}>
            <span className={css.targetIcon} aria-hidden="true">
              <StarOutlineIcon size={18} />
            </span>
            <div className={css.targetMeta}>
              <div className={css.targetName} title={target.displayName}>
                {target.displayName}
              </div>
              <div className={css.targetRepo} title={target.repository}>
                {target.repository}
              </div>
            </div>
          </div>

          <p className={css.description}>{t("extensions.starPrompt.description")}</p>

          <Checkbox
            className={css.rememberCheckbox}
            checked={remember}
            disabled={saving}
            onChange={setRemember}
            label={t("extensions.starPrompt.dontAskAgain")}
          />

          {error !== null && (
            <p className={css.error} role="alert">
              {error}
            </p>
          )}
        </div>
      )}
    </Modal>
  );
}
