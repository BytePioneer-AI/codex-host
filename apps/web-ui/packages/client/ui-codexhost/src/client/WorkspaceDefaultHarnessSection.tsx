/**
 * Multi-root native Harness support badge strip and Edit-mode Default Harness section
 * shared inside the unified `RemoteWorkspaceDialog`.
 */
import type { ProjectHarnessSelection } from "@codexhost/shared-contracts";
import { useId, useState, type ReactNode } from "react";
import {
  harnessIconSources,
  IconChevronDownOutlineRegular,
  IconDataOutlineRegular,
  Menu,
  RemotePluginIcon,
  SegmentedControl,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  MULTI_ROOT_NATIVE_HARNESSES,
  type WorkspaceSettingsResponse,
} from "./create-workspace-model.ts";
import css from "./RemoteWorkspaceDialog.module.css";

type Translate = PropsLocale<"codexhostImport">["t"];

function harnessIcon(id: string, size = 14): ReactNode {
  return (
    <RemotePluginIcon
      id={id}
      {...harnessIconSources(id)}
      size={size}
      fallback={<IconDataOutlineRegular size={size} />}
    />
  );
}

/**
 * Lightweight badge strip below Source folders explicitly listing the Harnesses
 * that natively receive multi-folder additional directory permissions.
 */
export function MultiRootEngineSupportStrip({ t }: { readonly t: Translate }): ReactNode {
  return (
    <div className={css.multiRootSupport} data-workspace-multiroot-support="">
      <div className={css.multiRootSupportRow}>
        <span className={css.multiRootSupportLabel}>
          {t("createWorkspace.multiRootNativeLabel")}
        </span>
        <div className={css.multiRootEngineList}>
          {MULTI_ROOT_NATIVE_HARNESSES.map((engine) => (
            <span
              key={engine.id}
              className={css.multiRootEnginePill}
              data-multiroot-engine={engine.id}
            >
              <span className={css.multiRootEngineIcon} aria-hidden="true">
                {harnessIcon(engine.id, 14)}
              </span>
              <span>{engine.label}</span>
            </span>
          ))}
        </div>
      </div>
      <p className={css.multiRootSupportNote}>{t("createWorkspace.multiRootSupportNote")}</p>
    </div>
  );
}

export interface WorkspaceDefaultHarnessSectionProps {
  readonly config: WorkspaceSettingsResponse;
  readonly mode: ProjectHarnessSelection["mode"];
  readonly harnessId: string;
  readonly disabled: boolean;
  readonly onModeChange: (nextMode: ProjectHarnessSelection["mode"], fallbackId?: string) => void;
  readonly onHarnessChange: (nextHarnessId: string) => void;
  readonly t: Translate;
}

/** Default Harness selector shown inside Edit mode of the unified Workspace modal. */
export function WorkspaceDefaultHarnessSection({
  config,
  mode,
  harnessId,
  disabled,
  onModeChange,
  onHarnessChange,
  t,
}: WorkspaceDefaultHarnessSectionProps): ReactNode {
  const segmentedId = useId();
  const [menuOpen, setMenuOpen] = useState(false);

  const items: { id: string; label: string; icon: ReactNode; disabled?: boolean }[] =
    config.harnesses.map(({ id, name }) => ({ id, label: name, icon: harnessIcon(id, 16) }));
  const savedHarnessId =
    config.selection.mode === "manual" ? config.selection.harnessId : undefined;
  if (savedHarnessId && !items.some(({ id }) => id === savedHarnessId)) {
    items.push({
      id: savedHarnessId,
      label: t("workspaceSettings.defaultHarness.unavailable", { name: savedHarnessId }),
      icon: harnessIcon(savedHarnessId, 16),
      disabled: true,
    });
  }
  const selected = items.find(({ id }) => id === harnessId);

  const options = [
    { value: "global" as const, label: t("workspaceSettings.defaultHarness.global") },
    { value: "last" as const, label: t("workspaceSettings.defaultHarness.last") },
    { value: "manual" as const, label: t("workspaceSettings.defaultHarness.manual") },
  ];

  const descKey =
    mode === "global"
      ? "workspaceSettings.defaultHarness.globalDesc"
      : mode === "last"
        ? "workspaceSettings.defaultHarness.lastDesc"
        : "workspaceSettings.defaultHarness.manualDesc";

  return (
    <div className={css.harnessSection} data-workspace-default-harness="">
      <div className={css.sectionLabel}>{t("workspaceSettings.defaultHarness")}</div>
      <SegmentedControl
        id={segmentedId}
        value={mode}
        options={options}
        label={t("workspaceSettings.defaultHarness")}
        disabled={disabled}
        onChange={(nextMode) => {
          setMenuOpen(false);
          const fallback =
            nextMode === "manual" && harnessId === ""
              ? items.find((item) => !item.disabled)?.id
              : undefined;
          onModeChange(nextMode, fallback);
        }}
      />
      <p className={css.subtleHint}>{t(descKey)}</p>
      {mode === "manual" && (
        <Menu
          open={menuOpen}
          portal
          autoFocus
          listClassName={css.harnessMenu}
          items={items}
          selectedId={harnessId}
          onClose={() => setMenuOpen(false)}
          onSelect={(id) => {
            onHarnessChange(id);
            setMenuOpen(false);
          }}
          anchor={
            <button
              type="button"
              className={css.harnessTrigger}
              aria-label={
                selected
                  ? t("workspaceSettings.defaultHarness.select", { name: selected.label })
                  : t("workspaceSettings.defaultHarness.choose")
              }
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              disabled={disabled}
              onClick={() => setMenuOpen((prev) => !prev)}
            >
              {selected?.icon}
              <span className={css.harnessTriggerLabel}>
                {selected?.label ?? t("workspaceSettings.defaultHarness.choose")}
              </span>
              <IconChevronDownOutlineRegular size={14} className={css.harnessChevron} />
            </button>
          }
        />
      )}
    </div>
  );
}
