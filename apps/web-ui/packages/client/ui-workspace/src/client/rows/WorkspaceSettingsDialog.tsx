import { desktopProjectPathKey, type ProjectHarnessSelection } from "@codexhost/shared-contracts";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Folder, FolderPlus, X } from "lucide-react";
import {
  Button,
  harnessIconSources,
  IconChevronDownOutlineRegular,
  IconDataOutlineRegular,
  Menu,
  Modal,
  RemotePluginIcon,
  SegmentedControl,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { WorkspaceId, WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { abbreviateHomePath, workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import type { DirectoryFlowOwnerProps, WorkspaceBrowserProps } from "../contract/slots.ts";
import css from "./WorkspaceSettingsDialog.module.css";

interface WorkspaceSettingsResponse {
  workspaceId: string;
  title: string;
  rootPaths: string[];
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

function folderBasename(folderPath: string): string {
  const base = workspaceTitleOf(folderPath);
  return base !== "" ? base : folderPath;
}

function sameRootPaths(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every(
    (path, index) => desktopProjectPathKey(path) === desktopProjectPathKey(right[index]!),
  );
}

async function callWorkspaceSettings(
  request: {
    workspaceId: WorkspaceId;
    title?: string;
    rootPaths?: readonly string[];
    selection?: ProjectHarnessSelection;
  },
  signal?: AbortSignal,
): Promise<WorkspaceSettingsResponse> {
  const method = "workspace/settings";
  const response = await fetch(`api/${method}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: globalThis.crypto?.randomUUID?.() ?? `workspace-settings-${Date.now()}`,
      method,
      payload: { args: { request } },
    }),
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { result } = (await response.json()) as {
    result:
      { ok: true; value: WorkspaceSettingsResponse } | { ok: false; error: { message: string } };
  };
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

export function WorkspaceSettingsDialog({
  workspaceId,
  initialTitle,
  initialRootPaths,
  workspaces,
  home,
  directoryFlowAvailable,
  renderDirectoryFlow,
  onDeleteRequest,
  t,
  onClose,
}: {
  workspaceId: WorkspaceId;
  initialTitle: string;
  initialRootPaths: readonly string[];
  workspaces: readonly WorkspaceView[];
  home?: string | undefined;
  directoryFlowAvailable: boolean;
  renderDirectoryFlow: (owner: DirectoryFlowOwnerProps) => ReactNode;
  onDeleteRequest: () => void;
  t: WorkspaceBrowserProps["t"];
  onClose: () => void;
}) {
  const segmentedId = useId();
  const [config, setConfig] = useState<WorkspaceSettingsResponse>();
  const [titleDraft, setTitleDraft] = useState(initialTitle);
  const [rootPaths, setRootPaths] = useState<string[]>(() => [...initialRootPaths]);
  const [mode, setMode] = useState<ProjectHarnessSelection["mode"]>("global");
  const [harnessId, setHarnessId] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [folderNotice, setFolderNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const composingRef = useRef(false);

  const initialRootPathsRef = useRef(initialRootPaths);
  initialRootPathsRef.current = initialRootPaths;

  useEffect(() => {
    const load = new AbortController();
    void callWorkspaceSettings({ workspaceId }, load.signal)
      .then((response) => {
        if (load.signal.aborted) return;
        setConfig(response);
        setTitleDraft(response.title);
        setRootPaths(
          response.rootPaths.length > 0 ? response.rootPaths : [...initialRootPathsRef.current],
        );
        setMode(response.selection.mode);
        setHarnessId(response.selection.mode === "manual" ? response.selection.harnessId : "");
      })
      .catch(() => {
        if (!load.signal.aborted) setLoadFailed(true);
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

  const titleTrimmed = titleDraft.trim();
  const titleDuplicate =
    titleTrimmed !== "" &&
    workspaces.some(
      (workspace) =>
        !workspace.remote &&
        workspace.workspaceId !== workspaceId &&
        workspace.title === titleTrimmed,
    );

  const unchanged = useMemo(() => {
    if (config === undefined) return true;
    const sameTitle = titleTrimmed === config.title;
    const sameRoots = sameRootPaths(rootPaths, config.rootPaths);
    const sameHarness =
      mode === config.selection.mode &&
      (mode !== "manual" ||
        (config.selection.mode === "manual" && harnessId === config.selection.harnessId));
    return sameTitle && sameRoots && sameHarness;
  }, [config, titleTrimmed, rootPaths, mode, harnessId]);

  const invalid =
    titleTrimmed === "" ||
    titleDuplicate ||
    rootPaths.length === 0 ||
    (mode === "manual" && (!selected || selected.disabled));

  const close = () => {
    if (!saving) onClose();
  };

  const save = async () => {
    if (saving || unchanged || invalid || config === undefined) return;
    setSaving(true);
    setError(null);
    try {
      await callWorkspaceSettings({
        workspaceId,
        title: titleTrimmed,
        rootPaths,
        selection,
      });
      onClose();
    } catch (reason: unknown) {
      setError(
        reason instanceof Error && reason.message
          ? reason.message
          : t("workspaceSettings.saveFailed"),
      );
      setSaving(false);
    }
  };

  const addFolder = (pickedPath: string) => {
    setPickerOpen(false);
    const key = desktopProjectPathKey(pickedPath);
    if (rootPaths.some((existing) => desktopProjectPathKey(existing) === key)) {
      setFolderNotice(t("workspaceSettings.duplicateFolder"));
      return;
    }
    setFolderNotice(null);
    setError(null);
    setRootPaths((previous) => [...previous, pickedPath]);
  };

  const setPrimaryFolder = (index: number) => {
    if (index <= 0 || index >= rootPaths.length) return;
    setFolderNotice(null);
    setRootPaths((previous) => {
      const target = previous[index]!;
      return [target, ...previous.filter((_, idx) => idx !== index)];
    });
  };

  const removeFolder = (index: number) => {
    if (rootPaths.length <= 1) return;
    setFolderNotice(null);
    setRootPaths((previous) => previous.filter((_, idx) => idx !== index));
  };

  const harnessOptions = [
    { value: "global" as const, label: t("defaultHarness.global.short") },
    { value: "last" as const, label: t("defaultHarness.last.short") },
    { value: "manual" as const, label: t("defaultHarness.manual.short") },
  ];

  const flowOwner: DirectoryFlowOwnerProps = {
    open: pickerOpen,
    busy: false,
    onPicked: addFolder,
    onCancel: () => setPickerOpen(false),
    onError: (message) => {
      setPickerOpen(false);
      setFolderNotice(message);
    },
  };

  return (
    <>
      <Modal
        phoneSidebar
        open
        onClose={close}
        closeLabel={t("close")}
        title={t("workspaceSettings.title")}
        className={css.dialog}
        footer={
          <div className={css.footerBar}>
            <Button
              variant="ghost"
              className={css.removeWorkspaceButton}
              disabled={saving}
              onClick={() => {
                onClose();
                onDeleteRequest();
              }}
            >
              {t("delete.workspace")}
            </Button>
            <div className={css.footerActions}>
              <Button variant="outline" disabled={saving} onClick={close}>
                {t("cancel")}
              </Button>
              <Button
                variant="primary"
                disabled={saving || unchanged || invalid}
                onClick={() => void save()}
              >
                {t("workspaceSettings.save")}
              </Button>
            </div>
          </div>
        }
      >
        {config ? (
          <div className={css.form}>
            <div className={css.section}>
              <label className={css.sectionLabel} htmlFor={`${segmentedId}-name`}>
                {t("field.workspaceName")}
              </label>
              <div
                className={css.nameField}
                data-invalid={titleDuplicate || titleTrimmed === "" ? "true" : undefined}
              >
                <Folder size={15} strokeWidth={1.7} className={css.nameIcon} aria-hidden="true" />
                <input
                  id={`${segmentedId}-name`}
                  className={css.nameInput}
                  value={titleDraft}
                  aria-label={t("field.workspaceName")}
                  data-modal-autofocus
                  disabled={saving}
                  onChange={(event) => {
                    setTitleDraft(event.target.value);
                    setError(null);
                  }}
                  onCompositionStart={() => {
                    composingRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    composingRef.current = false;
                  }}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      !composingRef.current &&
                      !event.nativeEvent.isComposing &&
                      event.keyCode !== 229
                    ) {
                      event.preventDefault();
                      void save();
                    }
                  }}
                />
              </div>
              {titleDuplicate && (
                <div className={css.errorText} role="alert">
                  {t("conflict.named", { name: titleTrimmed })}
                </div>
              )}
            </div>

            <div className={css.section}>
              <div className={css.sectionLabel}>{t("workspaceSettings.sourceFolders")}</div>
              <div className={css.folderList} data-workspace-settings-folders="">
                {rootPaths.map((folderPath, index) => {
                  const displayName = folderBasename(folderPath);
                  const displayPath = abbreviateHomePath(folderPath, home);
                  const isPrimary = index === 0;
                  return (
                    <div
                      key={folderPath}
                      className={css.folderRow}
                      data-workspace-folder-row=""
                      data-primary={isPrimary ? "true" : undefined}
                    >
                      <Folder
                        size={15}
                        strokeWidth={1.7}
                        className={css.folderIcon}
                        aria-hidden="true"
                      />
                      <div className={css.folderText}>
                        <div className={css.folderHeading}>
                          <span className={css.folderName} title={displayName}>
                            {displayName}
                          </span>
                          {isPrimary && (
                            <span className={css.primaryBadge}>
                              {t("workspaceSettings.primary")}
                            </span>
                          )}
                        </div>
                        <span className={css.folderPath} title={folderPath}>
                          {displayPath}
                        </span>
                      </div>
                      <div className={css.folderActions}>
                        {!isPrimary && (
                          <button
                            type="button"
                            className={css.setPrimaryButton}
                            disabled={saving}
                            onClick={() => setPrimaryFolder(index)}
                          >
                            {t("workspaceSettings.setPrimary")}
                          </button>
                        )}
                        {rootPaths.length > 1 && (
                          <button
                            type="button"
                            className={css.removeFolderButton}
                            aria-label={t("workspaceSettings.removeFolder")}
                            disabled={saving}
                            onClick={() => removeFolder(index)}
                          >
                            <X size={14} strokeWidth={1.7} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
                {directoryFlowAvailable && (
                  <button
                    type="button"
                    className={css.addFolderButton}
                    disabled={saving}
                    data-workspace-settings-add-folder=""
                    onClick={() => {
                      setFolderNotice(null);
                      setPickerOpen(true);
                    }}
                  >
                    <FolderPlus
                      size={15}
                      strokeWidth={1.7}
                      className={css.folderIcon}
                      aria-hidden="true"
                    />
                    <span>{t("workspaceSettings.addFolder")}</span>
                  </button>
                )}
              </div>
              {folderNotice && (
                <div className={css.errorText} role="alert">
                  {folderNotice}
                </div>
              )}
              {rootPaths.length > 1 && (
                <p className={css.hintText}>{t("workspaceSettings.multiFolderHint")}</p>
              )}
            </div>

            <div className={css.section}>
              <div className={css.sectionLabel}>{t("defaultHarness.title")}</div>
              <SegmentedControl
                id={segmentedId}
                value={mode}
                options={harnessOptions}
                label={t("defaultHarness.title")}
                disabled={saving}
                onChange={(nextMode) => {
                  setMode(nextMode);
                  setMenuOpen(false);
                  if (nextMode === "manual" && harnessId === "") {
                    const fallback = items.find((item) => !item.disabled);
                    if (fallback) setHarnessId(fallback.id);
                  }
                }}
              />
              <p className={css.hintText}>{t(`defaultHarness.${mode}.desc`)}</p>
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
                    setHarnessId(id);
                    setMenuOpen(false);
                  }}
                  anchor={
                    <button
                      type="button"
                      className={css.harnessTrigger}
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
          </div>
        ) : loadFailed ? (
          <div className={css.errorText} role="alert">
            {t("workspaceSettings.loadFailed")}
          </div>
        ) : (
          <div className={css.statusText} role="status">
            {t("workspaceSettings.loading")}
          </div>
        )}
        {error && (
          <div className={css.errorText} role="alert">
            {error}
          </div>
        )}
      </Modal>
      {pickerOpen && renderDirectoryFlow(flowOwner)}
    </>
  );
}
