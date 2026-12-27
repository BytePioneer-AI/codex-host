/** Session-scoped native permissions: retain Adapter labels, descriptions, risk and creation scope. */
import { useEffect, useId, useRef, useState } from "react";
import clsx from "clsx";
import {
  IconChevronDownOutlineRegular,
  IconShieldOutlineRegular,
  IconWarningOutlineRegular,
  Menu,
  RiskConfirmation,
  SegmentedControl,
  Toast,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { InjectFace, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { NativePermissionMode, NativePermissions } from "./native.ts";
import { PERMISSION_ACCESS_NS, type PermissionAccessKey } from "./locales.ts";
import css from "./PermissionSelect.module.css";

const FULL_ACCESS = ":danger-full-access";
const FULL_ACCESS_REVIEW = [
  { value: FULL_ACCESS, label: "approval.never", hint: "approval.never.description" },
  {
    value: ":codexhost-full-access-user",
    label: "approval.user",
    hint: "approval.user.description",
  },
  {
    value: ":codexhost-full-access-auto",
    label: "approval.auto",
    hint: "approval.auto.description",
  },
] as const;

const CODEX_ACCESS_KEYS: ReadonlySet<string> = new Set([
  "codex.:read-only",
  "codex.:workspace",
  "codex.:codexhost-approve-for-me",
  "codex.:codexhost-approve-for-me.description",
  "codex.:danger-full-access",
]);

/** Shield with an exclamation mark: the trigger glyph of a dangerous mode. */
const ShieldAlertIcon = () => (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M8 1.75 2.75 3.6v3.9c0 3.1 2.1 5.4 5.25 6.75 3.15-1.35 5.25-3.65 5.25-6.75V3.6L8 1.75Z"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinejoin="round"
    />
    <path d="M8 5.6v3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    <circle cx="8" cy="10.6" r="0.75" fill="currentColor" />
  </svg>
);

export interface PermissionSelectInjected {
  /** Send the native mode ID through the existing command path and surface rejection. */
  select: (modeId: string) => Promise<boolean>;
}

export type PermissionSelectProps = PropsRuntime<"conversation.input.permission"> &
  InjectFace<PermissionSelectInjected> &
  PropsLocale<typeof PERMISSION_ACCESS_NS>;

export function PermissionSelect({ locked, select, useProjection, t }: PermissionSelectProps) {
  const approvalId = useId();
  const approvalPanel = useRef<HTMLDivElement>(null);
  const selection = useProjection("permissions");
  const native: NativePermissions | null | undefined = useProjection("nativePermissions");
  const [pick, setPick] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState<NativePermissionMode | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState<{ text: string; seq: number } | null>(null);
  const unavailable = locked || native?.locked === true;

  useEffect(() => {
    if (
      !unavailable &&
      native?.selectable &&
      native.catalog &&
      (confirmation === null || native.catalog.modes.some((mode) => mode.id === confirmation.id))
    )
      return;
    setOpen(false);
    setConfirmation(null);
    setAcknowledged(false);
  }, [native, unavailable, confirmation]);

  if (selection === undefined || !native?.selectable || native.catalog === null) return null;
  const catalog = native.catalog.modes;
  const approvals =
    native.harnessId === "codex"
      ? FULL_ACCESS_REVIEW.filter(({ value }) => catalog.some((mode) => mode.id === value))
      : [];
  const activeApproval = approvals.find(({ value }) => value === selection.currentValue);
  const fullAccess =
    native.harnessId === "codex" &&
    (selection.currentValue === ":codexhost-full-access-custom" ||
      FULL_ACCESS_REVIEW.some(({ value }) => value === selection.currentValue));
  const selectedId = fullAccess ? FULL_ACCESS : selection.currentValue;
  const modes = catalog
    .filter((mode) => mode.id === FULL_ACCESS || !approvals.some(({ value }) => value === mode.id))
    .map((mode) => {
      const key = `codex.${mode.id}` as PermissionAccessKey;
      const descriptionKey = `${key}.description` as PermissionAccessKey;
      return native.harnessId === "codex" && CODEX_ACCESS_KEYS.has(key)
        ? {
            ...mode,
            label: t(key),
            ...(CODEX_ACCESS_KEYS.has(descriptionKey) ? { description: t(descriptionKey) } : {}),
          }
        : mode;
    });
  const current = modes.find((mode) => mode.id === selectedId);
  const followsCodexSettings = native.harnessId === "codex" && selection.currentValue === "";
  const label =
    current?.label ?? t(followsCodexSettings ? "codex.configuration" : "native.configuration");
  const unmatchedDescription = t(
    followsCodexSettings ? "codex.configuration.description" : "native.configuration.description",
  );
  const busy = pick !== null || confirmation !== null;
  const closeConfirmation = () => {
    setAcknowledged(false);
    setConfirmation(null);
  };
  const submit = (id: string): void => {
    setPick(id);
    void select(id)
      .catch((cause: unknown) => {
        const text = cause instanceof Error ? cause.message : String(cause);
        setError((previous) => ({ text, seq: (previous?.seq ?? 0) + 1 }));
      })
      .finally(() => setPick(null));
  };

  return (
    <>
      <Menu
        open={open}
        portal
        side="top"
        selectedId={selectedId}
        items={modes.map((mode) => ({
          id: mode.id,
          label: (
            <span className={clsx(css.optionCopy, mode.dangerous && css.dangerous)}>
              <span>{mode.label}</span>
              {mode.description ? (
                <span className={css.description}>{mode.description}</span>
              ) : null}
            </span>
          ),
          ...(mode.dangerous ? { icon: <IconWarningOutlineRegular size={16} /> } : {}),
        }))}
        onSelect={(id) => {
          if (unavailable || busy) return;
          if (id === FULL_ACCESS && activeApproval && approvalPanel.current) {
            approvalPanel.current
              .querySelector<HTMLButtonElement>('[aria-selected="true"]')
              ?.focus();
            return;
          }
          setOpen(false);
          if (id === selection.currentValue) return;
          const mode = modes.find((item) => item.id === id);
          if (!mode) return;
          if (mode.dangerous) {
            setAcknowledged(false);
            setConfirmation(mode);
          } else submit(id);
        }}
        onClose={() => setOpen(false)}
        footer={
          native.scope === "atCreate"
            ? [{ type: "label", id: "scope", text: t("native.atCreate") }]
            : []
        }
        anchor={
          <button
            type="button"
            className={clsx(css.trigger, current?.dangerous && css.triggerDangerous)}
            aria-label={t("mode", { name: label })}
            title={
              native.locked
                ? t("native.atCreate")
                : current
                  ? current.description
                  : unmatchedDescription
            }
            disabled={unavailable || busy}
            onClick={() => setOpen(!open)}
          >
            <span className={css.triggerIcon}>
              {current?.dangerous ? <ShieldAlertIcon /> : <IconShieldOutlineRegular />}
            </span>
            <span className={css.triggerLabel}>{label}</span>
            <span className={clsx(css.chevron, open && css.chevronOpen)}>
              <IconChevronDownOutlineRegular />
            </span>
          </button>
        }
      >
        {activeApproval && approvals.length > 1 ? (
          <div className={css.approvals} ref={approvalPanel} aria-busy={busy}>
            <div className={css.approvalTitle}>{t("approval.title")}</div>
            <SegmentedControl
              id={approvalId}
              label={t("approval.title")}
              className={css.segments}
              value={activeApproval.value}
              options={approvals.map(({ value, label, hint }) => ({
                value,
                label: t(label),
                title: t(hint),
              }))}
              disabled={unavailable}
              onChange={(id) => {
                if (!busy) submit(id);
              }}
            />
            <div
              role="tabpanel"
              id={approvalId + "-" + activeApproval.value + "-panel"}
              aria-labelledby={approvalId + "-" + activeApproval.value}
            >
              {t(activeApproval.hint)}
            </div>
          </div>
        ) : null}
      </Menu>
      {confirmation ? (
        <RiskConfirmation
          open
          title={t("native.confirm.title", { name: confirmation.label })}
          description={confirmation.description ?? t("native.confirm.description")}
          acknowledgeLabel={t("confirm.acknowledge")}
          cancelLabel={t("confirm.cancel")}
          closeLabel={t("close")}
          confirmLabel={t("native.confirm.enable")}
          acknowledged={acknowledged}
          disabled={unavailable}
          onAcknowledgedChange={setAcknowledged}
          onCancel={closeConfirmation}
          onConfirm={() => {
            const id = confirmation.id;
            closeConfirmation();
            submit(id);
          }}
        />
      ) : null}
      {error ? (
        <Toast
          key={error.seq}
          text={t("native.error", { message: error.text })}
          icon={<IconWarningOutlineRegular />}
          onDone={() => setError(null)}
        />
      ) : null}
    </>
  );
}
