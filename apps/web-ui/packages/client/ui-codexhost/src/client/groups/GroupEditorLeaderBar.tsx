import type { ReactNode } from "react";
import clsx from "clsx";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import css from "./GroupEditorModal.module.css";

export interface GroupEditorLeaderBarProps {
  readonly leaderModeEnabled: boolean;
  readonly lightweightModeEnabled: boolean;
  readonly leaderDisplayName: string | undefined;
  readonly submitting: boolean;
  readonly onLeaderModeChange: (checked: boolean) => void;
  readonly onLightweightModeChange: (checked: boolean) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function GroupEditorLeaderBar({
  leaderModeEnabled,
  lightweightModeEnabled,
  leaderDisplayName,
  submitting,
  onLeaderModeChange,
  onLightweightModeChange,
  t,
}: GroupEditorLeaderBarProps): ReactNode {
  return (
    <div
      className={clsx(css.leaderModeBar, leaderModeEnabled && css.leaderModeBarActive)}
      data-group-leader-bar=""
    >
      <div className={css.leaderModeCopy}>
        <div className={css.leaderModeTitleRow}>
          <span className={css.leaderModeTitle}>{t("editor.leaderMode")}</span>
          <span className={css.optionalTag}>{t("editor.nameOptional")}</span>
        </div>
        <span className={css.leaderModeDesc}>{t("editor.leaderModeDesc")}</span>
      </div>
      <div className={css.leaderModeControls}>
        {leaderModeEnabled && (
          <span
            className={clsx(
              css.leaderModeStatus,
              leaderDisplayName === undefined && css.leaderModeStatusMuted,
            )}
            data-group-leader-current=""
          >
            {leaderDisplayName !== undefined
              ? t("editor.leaderCurrent", { name: leaderDisplayName })
              : t("editor.leaderPickHint")}
          </span>
        )}
        <span data-group-leader-toggle="">
          <Switch
            checked={leaderModeEnabled}
            label={t("editor.leaderMode")}
            disabled={submitting}
            onChange={onLeaderModeChange}
          />
        </span>
      </div>
      {leaderModeEnabled && (
        <div className={css.lightweightSubRow} data-group-lightweight-bar="">
          <div className={css.leaderModeCopy}>
            <span className={css.leaderModeTitle}>{t("editor.lightweightMode")}</span>
            <span className={css.leaderModeDesc}>{t("editor.lightweightModeDesc")}</span>
          </div>
          <span data-group-lightweight-toggle="">
            <Switch
              checked={lightweightModeEnabled}
              label={t("editor.lightweightMode")}
              disabled={submitting}
              onChange={onLightweightModeChange}
            />
          </span>
        </div>
      )}
    </div>
  );
}

export interface GroupRoleRetryButtonProps {
  readonly disabled: boolean;
  readonly loadRoles: () => Promise<readonly unknown[]>;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function GroupRoleRetryButton({
  disabled,
  loadRoles,
  t,
}: GroupRoleRetryButtonProps): ReactNode {
  return (
    <Button
      variant="outline"
      size="sm"
      className={css.permissionRetryBtn}
      disabled={disabled}
      onClick={() => void loadRoles().catch(() => undefined)}
    >
      {t("editor.rolesRetry")}
    </Button>
  );
}
