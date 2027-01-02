/**
 * Lightweight install-time confirmation modal shown before installing a Marketplace or GitHub
 * plugin when local `gh` is logged in, the user hasn't saved a preference ("ask"), and the target
 * repository isn't already starred.
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { StarIcon } from "@solar-icons/react/linear";
import {
  Button,
  Checkbox,
  Modal,
  SettingsGroup,
  SettingsRow,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import css from "./ExtensionInstallStarModal.module.css";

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
  // Parent builds a fresh object every render. Remember whether the prompt was
  // open and which repository it showed, and reset only on closed -> open or
  // when that identity changes while open. A re-render during setAutoStar must
  // not clear `saving`, but closing and reopening the same repository must.
  const promptRepository = target?.repository;
  const promptDisplayName = target?.displayName;
  const promptOpen = target !== null;
  const promptSessionRef = useRef<{
    open: boolean;
    repository: string | undefined;
    displayName: string | undefined;
  }>({ open: false, repository: undefined, displayName: undefined });

  useLayoutEffect(() => {
    const previous = promptSessionRef.current;
    const opened = promptOpen && !previous.open;
    const identityChanged =
      promptOpen &&
      previous.open &&
      (previous.repository !== promptRepository || previous.displayName !== promptDisplayName);
    promptSessionRef.current = {
      open: promptOpen,
      repository: promptRepository,
      displayName: promptDisplayName,
    };
    if (!opened && !identityChanged) return;
    setRemember(false);
    setSaving(false);
    setError(null);
  }, [promptOpen, promptRepository, promptDisplayName]);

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
      dismissible={!saving}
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
            icon={<UiIcon icon={StarIcon} size={14} />}
            onClick={() => void handleSelect(true)}
          >
            {t("extensions.starPrompt.installAndStar")}
          </Button>
        </div>
      }
    >
      {target && (
        <div className={css.body} data-extension-install-star-modal>
          <SettingsGroup aria-label={target.displayName}>
            <SettingsRow
              title={
                <span className={css.targetHeader}>
                  <span className={css.targetIcon} aria-hidden="true">
                    <UiIcon icon={StarIcon} size={16} />
                  </span>
                  <span className={css.targetName} title={target.displayName}>
                    {target.displayName}
                  </span>
                </span>
              }
              description={
                <span className={css.targetRepo} title={target.repository}>
                  {target.repository}
                </span>
              }
            />
          </SettingsGroup>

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
