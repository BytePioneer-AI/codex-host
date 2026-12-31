/** Modal for manually adding a local Git repository by path input or directory browsing. */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import { Button, Modal } from "@deepseek-ai/dsh-client-ui-primitives";
import type { AddRepoOutcome } from "./git-store.ts";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  FolderIcon,
  FolderOpenIcon,
} from "./git-workbench-icons.tsx";
import type { GitDirectoryEntry, GitDirectoryListing } from "./git-workbench-types.ts";
import css from "./GitAddRepoModal.module.css";

export interface GitAddRepoModalProps {
  readonly open: boolean;
  readonly workspaceRoot?: string;
  readonly canBrowse: boolean;
  readonly canPickNative: boolean;
  readonly listDirectory?: (path?: string, signal?: AbortSignal) => Promise<GitDirectoryListing>;
  readonly pickDirectory?: (options?: { readonly defaultPath?: string }) => Promise<string | null>;
  readonly t: TranslateNS<"codexhostGit">;
  readonly onAdd: (path: string) => Promise<AddRepoOutcome>;
  readonly onClose: () => void;
}

export function GitAddRepoModal({
  open,
  workspaceRoot,
  canBrowse,
  canPickNative,
  listDirectory,
  pickDirectory,
  t,
  onAdd,
  onClose,
}: GitAddRepoModalProps): ReactNode {
  const [pathInput, setPathInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [pickingNative, setPickingNative] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [listing, setListing] = useState<GitDirectoryListing | null>(null);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);

  const composingRef = useRef(false);
  const browseAbortRef = useRef<AbortController | null>(null);
  const openSessionRef = useRef(0);
  const actionBusy = submitting || pickingNative;

  const loadDir = useCallback(
    async (targetPath?: string) => {
      if (!canBrowse || !listDirectory) return;
      browseAbortRef.current?.abort();
      const controller = new AbortController();
      browseAbortRef.current = controller;
      setBrowseLoading(true);
      setBrowseError(null);
      try {
        const result = await listDirectory(targetPath, controller.signal);
        if (controller.signal.aborted) return;
        setListing(result);
        setBrowseLoading(false);
      } catch (error) {
        if (controller.signal.aborted) return;
        setBrowseLoading(false);
        setBrowseError(error instanceof Error ? error.message : String(error));
      }
    },
    [canBrowse, listDirectory],
  );

  useEffect(() => {
    openSessionRef.current += 1;
    setPickingNative(false);
    if (!open) {
      browseAbortRef.current?.abort();
      return;
    }
    setPathInput(workspaceRoot ?? "");
    setErrorText(null);
    setSubmitting(false);
    if (canBrowse && listDirectory) {
      void loadDir(workspaceRoot);
    }
    return () => {
      openSessionRef.current += 1;
      browseAbortRef.current?.abort();
    };
  }, [open, workspaceRoot, canBrowse, listDirectory, loadDir]);

  const submitPath = useCallback(
    async (candidate: string) => {
      const trimmed = candidate.trim();
      if (!trimmed || actionBusy) return;
      setSubmitting(true);
      setErrorText(null);
      const outcome = await onAdd(trimmed);
      setSubmitting(false);
      if (outcome.ok) {
        onClose();
      } else {
        setErrorText(outcome.message);
      }
    },
    [actionBusy, onAdd, onClose],
  );

  const handleSubmit = (event: FormEvent): void => {
    event.preventDefault();
    void submitPath(pathInput);
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "Enter") {
      if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) {
        return;
      }
      event.preventDefault();
      void submitPath(pathInput);
    }
  };

  const handlePickNative = async (): Promise<void> => {
    if (!pickDirectory || actionBusy) return;
    const session = openSessionRef.current;
    const defaultPath = pathInput.trim() || workspaceRoot;
    setPickingNative(true);
    setErrorText(null);
    try {
      const picked = await pickDirectory(defaultPath ? { defaultPath } : undefined);
      if (openSessionRef.current !== session) return;
      if (picked) {
        setPathInput(picked);
        if (canBrowse && listDirectory) {
          void loadDir(picked);
        }
      }
    } catch (error) {
      if (openSessionRef.current !== session) return;
      setErrorText(error instanceof Error ? error.message : String(error));
    } finally {
      if (openSessionRef.current === session) {
        setPickingNative(false);
      }
    }
  };

  const parentCrumb: GitDirectoryEntry | undefined =
    listing && listing.crumbs.length >= 2 ? listing.crumbs[listing.crumbs.length - 2] : undefined;

  const visibleEntries = (listing?.entries ?? []).filter((entry) => !entry.hidden);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("repos.addModalTitle")}
      description={t("repos.addModalDescription")}
      closeLabel={t("notice.dismiss")}
      className={css.dialog}
      footer={
        <div className={css.footer}>
          <Button variant="ghost" size="sm" onClick={onClose} disabled={actionBusy}>
            {t("group.cancel")}
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={actionBusy || pathInput.trim().length === 0}
            onClick={() => void submitPath(pathInput)}
          >
            {submitting ? t("repos.addingAction") : t("repos.addAction")}
          </Button>
        </div>
      }
    >
      <form className={css.form} onSubmit={handleSubmit}>
        <div className={css.inputRow}>
          <input
            type="text"
            className={css.pathInput}
            data-modal-autofocus=""
            value={pathInput}
            disabled={actionBusy}
            placeholder={t("repos.pathPlaceholder")}
            onChange={(event) => {
              setPathInput(event.target.value);
              if (errorText) setErrorText(null);
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onKeyDown={handleInputKeyDown}
          />
          {canPickNative && pickDirectory && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={actionBusy}
              data-git-add-repo-native-pick=""
              onClick={() => void handlePickNative()}
            >
              {t("repos.browseNative")}
            </Button>
          )}
        </div>

        {errorText && (
          <div className={css.errorBox} role="alert">
            {errorText}
          </div>
        )}

        {canBrowse && listDirectory && (
          <div className={css.browser}>
            <div className={css.browserToolbar}>
              <button
                type="button"
                className={css.parentBtn}
                disabled={!parentCrumb || browseLoading}
                title={t("repos.parentDir")}
                onClick={() => {
                  if (!parentCrumb) return;
                  setPathInput(parentCrumb.path);
                  void loadDir(parentCrumb.path);
                }}
              >
                <ChevronLeftIcon size={13} />
                <span>{t("repos.parentDir")}</span>
              </button>

              <div className={css.crumbs} title={listing?.path}>
                {(listing?.crumbs ?? []).map((crumb, idx, arr) => {
                  const isCurrent = idx === arr.length - 1;
                  return (
                    <span key={crumb.path} className={css.crumbItem}>
                      {idx > 0 && arr[idx - 1]?.name !== "/" && (
                        <span className={css.crumbSep} aria-hidden="true">
                          /
                        </span>
                      )}
                      <button
                        type="button"
                        className={isCurrent ? `${css.crumbBtn} ${css.crumbCurrent}` : css.crumbBtn}
                        disabled={browseLoading}
                        onClick={() => {
                          setPathInput(crumb.path);
                          void loadDir(crumb.path);
                        }}
                      >
                        {crumb.name || "/"}
                      </button>
                    </span>
                  );
                })}
              </div>
            </div>

            <div className={css.dirList}>
              {browseLoading && !listing ? (
                <div className={css.emptyState}>{t("repos.loadingDirs")}</div>
              ) : browseError ? (
                <div className={css.browseError}>{browseError}</div>
              ) : visibleEntries.length === 0 ? (
                <div className={css.emptyState}>{t("repos.emptyDirs")}</div>
              ) : (
                visibleEntries.map((entry) => {
                  const isSelected = pathInput.trim() === entry.path;
                  return (
                    <div
                      key={entry.path}
                      className={isSelected ? `${css.dirRow} ${css.dirRowSelected}` : css.dirRow}
                    >
                      <button
                        type="button"
                        className={css.dirSelectBtn}
                        onClick={() => {
                          setPathInput(entry.path);
                          if (errorText) setErrorText(null);
                        }}
                        onDoubleClick={() => {
                          setPathInput(entry.path);
                          void loadDir(entry.path);
                        }}
                      >
                        {isSelected ? (
                          <FolderOpenIcon size={14} className={css.dirIcon} />
                        ) : (
                          <FolderIcon size={14} className={css.dirIcon} />
                        )}
                        <span className={css.dirName}>{entry.name}</span>
                      </button>
                      <button
                        type="button"
                        className={css.dirEnterBtn}
                        aria-label={entry.name}
                        onClick={() => {
                          setPathInput(entry.path);
                          void loadDir(entry.path);
                        }}
                      >
                        <ChevronRightIcon size={13} />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}
      </form>
    </Modal>
  );
}
