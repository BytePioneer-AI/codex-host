import type { ProjectHarnessSelection } from "@codexhost/shared-contracts";
import { useEffect, useId, useState, type ReactNode } from "react";
import {
  Button,
  harnessIconSources,
  IconChevronDownOutlineRegular,
  IconDataOutlineRegular,
  Menu,
  Modal,
  RemotePluginIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { WorkspaceId } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { WorkspaceBrowserProps } from "../contract/slots.ts";
import css from "./WorkspaceBrowser.module.css";

interface ProjectDefaultHarness {
  selection: ProjectHarnessSelection;
  harnesses: { id: string; name: string }[];
}

function harnessIcon(id: string) {
  return (
    <RemotePluginIcon
      id={id}
      {...harnessIconSources(id)}
      size={16}
      fallback={<IconDataOutlineRegular size={16} />}
    />
  );
}

async function projectDefaultHarness(
  request: { workspaceId: WorkspaceId; selection?: ProjectHarnessSelection },
  signal?: AbortSignal,
): Promise<unknown> {
  const method = "workspace/defaultHarness";
  const response = await fetch(`api/${method}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: globalThis.crypto?.randomUUID?.() ?? `project-default-${Date.now()}`,
      method,
      payload: { args: { request } },
    }),
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { result } = (await response.json()) as {
    result: { ok: true; value: unknown } | { ok: false; error: { code?: string; message: string } };
  };
  if (!result.ok) {
    const err = new Error(result.error.message) as Error & { code?: string };
    if (result.error.code !== undefined) err.code = result.error.code;
    throw err;
  }
  return result.value;
}

export function ProjectDefaultHarnessDialog({
  workspaceId,
  title,
  t,
  onClose,
}: {
  workspaceId: WorkspaceId;
  title: string;
  t: WorkspaceBrowserProps["t"];
  onClose: () => void;
}) {
  const [config, setConfig] = useState<ProjectDefaultHarness>();
  const radioName = useId();
  const [mode, setMode] = useState<ProjectHarnessSelection["mode"]>("global");
  const [harnessId, setHarnessId] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<
    { readonly kind: "loadFailed" | "saveFailed"; readonly detail?: string } | undefined
  >();

  useEffect(() => {
    const load = new AbortController();
    void projectDefaultHarness({ workspaceId }, load.signal)
      .then((response) => {
        if (load.signal.aborted) return;
        const config = response as ProjectDefaultHarness;
        setConfig(config);
        setMode(config.selection.mode);
        setHarnessId(config.selection.mode === "manual" ? config.selection.harnessId : "");
      })
      .catch((reason: unknown) => {
        if (load.signal.aborted) return;
        const code =
          reason && typeof reason === "object" && "code" in reason
            ? (reason as { code?: unknown }).code
            : undefined;
        const detail =
          (code === "remote/unsupported" || code === "remote/offline") && reason instanceof Error
            ? reason.message
            : undefined;
        setError({ kind: "loadFailed", ...(detail ? { detail } : {}) });
      });
    return () => load.abort();
  }, [workspaceId]);

  const items: { id: string; label: string; icon: ReactNode; disabled?: boolean }[] =
    config?.harnesses.map(({ id, name }) => ({ id, label: name, icon: harnessIcon(id) })) ?? [];
  const savedHarnessId =
    config?.selection.mode === "manual" ? config.selection.harnessId : undefined;
  if (savedHarnessId && !items.some(({ id }) => id === savedHarnessId)) {
    const id = savedHarnessId;
    items.push({
      id,
      label: t("defaultHarness.unavailable", { name: id }),
      icon: harnessIcon(id),
      disabled: true,
    });
  }
  const selected = items.find(({ id }) => id === harnessId);
  const selection: ProjectHarnessSelection = mode === "manual" ? { mode, harnessId } : { mode };
  const unchanged =
    config === undefined ||
    (mode === config.selection.mode &&
      (mode !== "manual" ||
        (config.selection.mode === "manual" && harnessId === config.selection.harnessId)));
  const invalid = mode === "manual" && (!selected || selected.disabled);
  const close = () => {
    if (!saving) onClose();
  };
  const save = async () => {
    if (saving || unchanged || invalid) return;
    setSaving(true);
    setError(undefined);
    try {
      await projectDefaultHarness({ workspaceId, selection });
      onClose();
    } catch (reason: unknown) {
      const code =
        reason && typeof reason === "object" && "code" in reason
          ? (reason as { code?: unknown }).code
          : undefined;
      const detail =
        (code === "remote/unsupported" || code === "remote/offline") && reason instanceof Error
          ? reason.message
          : undefined;
      setError({ kind: "saveFailed", ...(detail ? { detail } : {}) });
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={close}
      closeLabel={t("close")}
      title={t("defaultHarness.title")}
      description={t("defaultHarness.description", { name: title })}
      footer={
        <>
          <Button variant="outline" disabled={saving} onClick={close}>
            {t("cancel")}
          </Button>
          <Button
            variant="primary"
            disabled={saving || unchanged || invalid}
            onClick={() => void save()}
          >
            {t("defaultHarness.save")}
          </Button>
        </>
      }
    >
      {config ? (
        <div className={css.defaultHarnessOptions}>
          <div role="radiogroup" aria-label={t("defaultHarness.title")}>
            {(["global", "last", "manual"] as const).map((value) => (
              <label key={value} className={css.defaultHarnessOption}>
                <input
                  type="radio"
                  name={radioName}
                  value={value}
                  checked={mode === value}
                  disabled={saving}
                  onChange={() => {
                    setMode(value);
                    setMenuOpen(false);
                  }}
                />
                <span className={css.defaultHarnessOptionText}>
                  <span className={css.defaultHarnessOptionTitle}>
                    {t(`defaultHarness.${value}`)}
                  </span>
                  <span className={css.defaultHarnessOptionDesc}>
                    {t(`defaultHarness.${value}.desc`)}
                  </span>
                </span>
              </label>
            ))}
          </div>
          {mode === "manual" && (
            <Menu
              open={menuOpen}
              portal
              autoFocus
              listClassName={css.defaultHarnessMenu}
              items={items}
              selectedId={harnessId}
              onClose={() => setMenuOpen(false)}
              onSelect={(id) => {
                setHarnessId(id);
                setMenuOpen(false);
              }}
              anchor={
                <button
                  type="button"
                  className={`${css.renameInput} ${css.defaultHarnessTrigger}`}
                  aria-label={
                    selected
                      ? t("defaultHarness.select", { name: selected.label })
                      : t("defaultHarness.choose")
                  }
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  disabled={saving}
                  onClick={() => setMenuOpen(!menuOpen)}
                >
                  {selected?.icon}
                  <span>{selected?.label ?? t("defaultHarness.choose")}</span>
                  <IconChevronDownOutlineRegular size={14} />
                </button>
              }
            />
          )}
        </div>
      ) : error === undefined ? (
        <div role="status">{t("defaultHarness.loading")}</div>
      ) : null}
      {error && (
        <div className={css.renameError} role="alert">
          {error.detail ?? t(`defaultHarness.${error.kind}`)}
        </div>
      )}
    </Modal>
  );
}
