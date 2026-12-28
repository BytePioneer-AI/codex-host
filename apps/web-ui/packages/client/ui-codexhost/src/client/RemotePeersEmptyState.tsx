import type { ReactNode } from "react";
import { ComputerTerminal01Icon, Globe02Icon, Link02Icon } from "@hugeicons/core-free-icons";
import { Button, UiIcon, settingsControlStyles } from "@deepseek-ai/dsh-client-ui-primitives";
import type { RemotePeersTranslate as Translate } from "./RemotePeerModals.tsx";
import css from "./RemotePeersPanel.module.css";

export function RemotePeersEmptyState({
  onAddStandard,
  onAddSsh,
  t,
}: {
  onAddStandard: () => void;
  onAddSsh: () => void;
  t: Translate;
}): ReactNode {
  return (
    <div className={css.emptyState}>
      <UiIcon icon={Globe02Icon} size={22} className={css.emptyIcon} />
      <p className={css.emptyTitle}>{t("remotePeers.emptyTitle")}</p>
      <p className={css.emptyDescription}>{t("remotePeers.emptyDescription")}</p>
      <div className={css.emptyActions}>
        <Button
          variant="tinted"
          className={settingsControlStyles.tintedAction}
          icon={<UiIcon icon={Link02Icon} size={14} />}
          onClick={onAddStandard}
        >
          {t("remotePeers.emptyAddLink")}
        </Button>
        <Button
          variant="outline"
          className={css.inlineAction}
          icon={<UiIcon icon={ComputerTerminal01Icon} size={14} />}
          onClick={onAddSsh}
        >
          {t("remotePeers.emptyAddSsh")}
        </Button>
      </div>
    </div>
  );
}
