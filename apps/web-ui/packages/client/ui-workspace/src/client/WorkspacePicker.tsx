/**
 * Workspace pick/add flow. WorkspacePickFlow is the reusable core (menu +
 * path error dialog) consumed directly by WorkspaceBrowser (same package) and
 * wrapped by WorkspacePicker for the conversation empty-state slot
 * registration. Directory picking itself lives in the composed flow package's
 * slot occupant (see the contract module doc): this core only opens the flow,
 * adopts the picked path, and owns the error surface. Adding a workspace has
 * exactly one route — pick a host directory, new or existing — because the
 * occupant's own create-folder affordance already covers creating one.
 */
import type { ReactNode, RefObject } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  IconFolderCloseRegular,
  IconPlusOutlineRegular,
  Menu,
  Modal,
  usePhoneSidebar,
  type MenuEntry,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  WorkspaceId,
  WorkspaceSnapshot,
  WorkspaceView,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import { workspaceDisplayTitle } from "@deepseek-ai/dsh-api-workspace-controller/default-workspace";
import type { SnapshotSelectorHook } from "@deepseek-ai/dsh-client-ui-slots";
import type { DirectoryFlowOwnerProps, WorkspacePickerProps } from "./contract/slots.ts";
import { HeroLocationWorkspacePicker } from "./HeroLocationWorkspacePicker.tsx";
import { isRemoteFallbackWorkspace } from "./rows/host-scope-filter.ts";
import css from "./WorkspacePicker.module.css";

const ADD_WORKSPACE = "::add-workspace";
const NO_WORKSPACE = "::no-workspace";

interface SearchableWorkspaceRow {
  readonly id: WorkspaceId;
  readonly title: string;
  readonly path: string;
}

function isSubsequence(needle: string, haystack: string): boolean {
  let cursor = 0;
  for (let index = 0; index < haystack.length && cursor < needle.length; index += 1) {
    if (haystack[index] === needle[cursor]) cursor += 1;
  }
  return cursor === needle.length;
}

/** Rank workspaces matching a picker query across display title (fuzzy) and path (substring). */
export function filterWorkspaceRows<T extends SearchableWorkspaceRow>(
  rows: readonly T[],
  query: string,
): readonly T[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return rows;
  const scored: Array<{ readonly row: T; readonly rank: number; readonly order: number }> = [];
  for (let order = 0; order < rows.length; order += 1) {
    const row = rows[order]!;
    const title = row.title.toLowerCase();
    const path = row.path.toLowerCase();
    let rank: number | null = null;
    if (title.startsWith(needle)) rank = 0;
    else if (title.includes(needle)) rank = 1;
    else if (path.includes(needle)) rank = 2;
    else if (isSubsequence(needle, title)) rank = 3;
    if (rank !== null) scored.push({ row, rank, order });
  }
  scored.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return scored.map((entry) => entry.row);
}

/** Core flow props: the owner supplies popover control and pick semantics. */
export interface WorkspacePickFlowProps {
  /** The standard locale seat, forwarded by whichever slot entry hosts the flow. */
  t: WorkspacePickerProps["t"];
  /** Popover visibility (anchor button toggle state, owner-local). */
  open: boolean;
  /** The anchor button element — the popover's placement anchor. */
  anchorRef?: RefObject<HTMLElement | null> | undefined;
  /** Selector hook over the workspace list (framework standard hook). */
  useWorkspaces: <S>(selector: (state: WorkspaceSnapshot) => S) => S;
  /** Adopt a picked host directory as a real Workspace. */
  createWorkspace: (input: { path: string }) => Promise<WorkspaceView>;
  /** Bound occupancy selector hook for this surface's directory-flow hole (empty leaves the surface with no add action). */
  useDirectoryFlow: SnapshotSelectorHook<boolean>;
  /** Render this surface's directory-flow hole with the owner conversation (the entry's narrowed renderSlot). */
  renderDirectoryFlow: (owner: DirectoryFlowOwnerProps) => ReactNode;
  /** A real Workspace was picked or created. */
  onPick: (workspaceId: WorkspaceId) => void;
  /** Explicit no-project choice, only offered by a supporting conversation owner. */
  onPickNone?: () => void;
  /** Close the popover (outside click / Escape / post-pick). */
  onClose: () => void;
  /** Report the picking interaction and adoption occupancy. */
  onBusyChange?: (busy: boolean) => void;
  /** Only offer the add action, hide existing workspaces. */
  addOnly?: boolean;
  /** Menu opening direction relative to the anchor. */
  side?: "bottom" | "top" | "right";
  /** Currently active workspace (trailing check in the picker list). */
  selectedId?: WorkspaceId | undefined;
}

/**
 * Render the pick menu plus the adoption error dialog.
 * @param props - owner-controlled flow props.
 * @returns menu + dialog elements.
 */
export function WorkspacePickFlow({
  t,
  open,
  anchorRef,
  useWorkspaces,
  createWorkspace,
  useDirectoryFlow,
  renderDirectoryFlow,
  onPick,
  onPickNone,
  onClose,
  addOnly = false,
  onBusyChange,
  side = "bottom",
  selectedId,
}: WorkspacePickFlowProps) {
  const workspaceSnapshot = useWorkspaces((state) => state);
  const workspaces = useMemo(
    () => workspaceSnapshot.items.filter((workspace) => !isRemoteFallbackWorkspace(workspace)),
    [workspaceSnapshot.items],
  );
  const showSearch = !addOnly && workspaces.length > 1;
  const [query, setQuery] = useState("");
  if ((!open || !showSearch) && query !== "") setQuery("");
  const getAnchorRect = useCallback(
    () => anchorRef?.current?.getBoundingClientRect() ?? null,
    [anchorRef],
  );
  const [errorOpen, setErrorOpen] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [flowOpen, setFlowOpen] = useState(false);
  const phoneSidebar = usePhoneSidebar();
  const phoneFlowOrigin = useRef(false);
  const [pickingFolder, setPickingFolder] = useState(false);
  // One picking interaction at a time: while the flow is open (native chooser
  // pending, browse dialog up) or its pick is being adopted, every other
  // menu action stays disabled — a late outcome must not race a concurrent
  // selection or adoption.
  const flowBusy = flowOpen || pickingFolder;
  useEffect(() => {
    onBusyChange?.(flowBusy);
  }, [flowBusy, onBusyChange]);

  // The occupied hole gates the picking affordance: with no composed flow the
  // entry simply is not there (the seam's documented no-flow default). The
  // framework-bound hook keeps occupancy live: flow plugins activate (and
  // HMR-reload) independently of this menu's renders.
  const flowAvailable = useDirectoryFlow((occupied) => occupied);
  // An occupant that unloads mid-interaction leaves nobody to cancel: an
  // open flow over an empty hole withdraws so the menu actions come back.
  // flowOpen is a dependency because the flow can also OPEN over an already
  // empty hole (Choose again after the occupant unloaded with the error
  // dialog up) — that transition must snap back too, not just occupancy loss.
  useEffect(() => {
    if (flowOpen && !flowAvailable) setFlowOpen(false);
  }, [flowOpen, flowAvailable]);
  const addEntries: MenuEntry[] = flowAvailable
    ? [
        {
          id: ADD_WORKSPACE,
          label: t("menu.addWorkspace"),
          icon: <IconPlusOutlineRegular size={16} />,
          disabled: flowBusy,
        },
      ]
    : [];
  // With workspaces listed, the add action pins below the scroll region
  // (divider + always visible); otherwise it IS the menu.
  const pinAdd = !addOnly && workspaces.length > 0;
  const allowNone = onPickNone !== undefined && !addOnly;
  const noneLabel = t("menu.noWorkspace");
  const defaultWorkspaceName = t("workspace.defaultName");
  const listed = useMemo(
    () =>
      pinAdd
        ? workspaces.map((workspace) => ({
            id: workspace.workspaceId,
            title: workspaceDisplayTitle(workspace.title, defaultWorkspaceName),
            path: workspace.path,
          }))
        : [],
    [pinAdd, workspaces, defaultWorkspaceName],
  );
  const trimmedQuery = query.trim();
  const matching = useMemo(
    () => (showSearch ? filterWorkspaceRows(listed, query) : listed),
    [showSearch, listed, query],
  );
  const noneEntries: MenuEntry[] =
    allowNone &&
    (trimmedQuery === "" || noneLabel.toLowerCase().includes(trimmedQuery.toLowerCase()))
      ? [{ id: NO_WORKSPACE, label: noneLabel, disabled: flowBusy }]
      : [];
  const items: MenuEntry[] = pinAdd
    ? [
        ...noneEntries,
        ...matching.map((workspace) => ({
          id: workspace.id,
          label: workspace.title,
          icon: <IconFolderCloseRegular size={16} />,
          disabled: flowBusy,
        })),
      ]
    : [...noneEntries, ...addEntries];
  // Nothing listed and nothing to add with (a composition that mounts this
  // package without any directory-picker): an empty popover would claim a
  // choice that does not exist, so the anchor gesture shows nothing at all.
  const menuIsEmpty = !allowNone && !pinAdd && addEntries.length === 0;

  const closeModal = (): void => {
    setErrorOpen(false);
    setModalError(null);
  };

  /** Adopt a picked directory; failures land in the folder-error dialog (Choose again reopens the flow). */
  const adoptDirectory = (path: string): Promise<void> =>
    createWorkspace({ path })
      .then((workspace) => {
        setFlowOpen(false);
        onPick(workspace.workspaceId);
      })
      .catch((reason: unknown) => {
        setModalError(reason instanceof Error ? reason.message : String(reason));
        setFlowOpen(false);
        setErrorOpen(true);
      });

  const openDirectoryFlow = useCallback((): void => {
    phoneFlowOrigin.current = phoneSidebar?.open === true;
    onClose();
    setErrorOpen(false);
    setModalError(null);
    setFlowOpen(true);
  }, [onClose, phoneSidebar?.open]);

  // A menu exists to disambiguate between targets. With no workspaces listed
  // and the add action the only entry left, the anchor gesture IS that action:
  // a one-row popover would cost a click and offer nothing to choose between.
  // The owner's open request is consumed the same way selecting the entry
  // would consume it (close the popover, raise the flow). An empty list is
  // only final once the baseline lands — until then the menu stays up with its
  // loading status instead of jumping into a flow the arriving list would have
  // made unnecessary; the add-only surface lists nothing and never waits.
  const listSettled = addOnly || workspaceSnapshot.phase === "ready";
  const addIsTheOnlyEntry = !allowNone && !pinAdd && listSettled && addEntries.length === 1;
  // `flowBusy` gates this exactly as it disables the equivalent menu entry: a
  // pick still being adopted owns the surface until it settles.
  useEffect(() => {
    if (open && addIsTheOnlyEntry && !flowBusy) openDirectoryFlow();
  }, [open, addIsTheOnlyEntry, flowBusy, openDirectoryFlow]);

  /** Owner side of the flow conversation: adopt keeps the flow open (busy) until the Host answers. */
  const flowOwner: DirectoryFlowOwnerProps = {
    open: flowOpen,
    busy: pickingFolder,
    onPicked: (path) => {
      setPickingFolder(true);
      void adoptDirectory(path).finally(() => {
        setPickingFolder(false);
      });
    },
    onCancel: () => {
      setFlowOpen(false);
    },
    onError: (message) => {
      setFlowOpen(false);
      setModalError(message);
      setErrorOpen(true);
    },
  };

  const handleSelect = (id: string): void => {
    if (id === NO_WORKSPACE) {
      onPickNone?.();
      return;
    }
    if (id === ADD_WORKSPACE) {
      openDirectoryFlow();
      return;
    }
    onPick(id as WorkspaceId);
  };

  return (
    <>
      <Menu
        open={open && !addIsTheOnlyEntry && !menuIsEmpty}
        anchor={null}
        items={items}
        {...(pinAdd ? { footer: addEntries } : {})}
        {...(showSearch
          ? {
              search: {
                label: t("picker.search"),
                value: query,
                onChange: setQuery,
                clearLabel: t("picker.clearSearch"),
                emptyMessage: t("picker.noResults"),
                skipAutoFocusOnTouch: true,
              },
            }
          : {})}
        selectedId={selectedId ?? (allowNone ? NO_WORKSPACE : undefined)}
        onSelect={handleSelect}
        onClose={onClose}
        side={side}
        portal
        getAnchorRect={getAnchorRect}
        focusReturnTarget={anchorRef?.current ?? undefined}
      />
      {open && !addIsTheOnlyEntry && !menuIsEmpty && workspaceSnapshot.phase === "pending" && (
        <div className={css.menuStatus} role="status">
          {t("picker.loading")}
        </div>
      )}
      {renderDirectoryFlow(flowOwner)}
      <Modal
        phoneSidebar
        phoneSidebarOrigin={phoneFlowOrigin.current}
        open={errorOpen}
        onClose={closeModal}
        closeLabel={t("close")}
        title={t("folderError.title")}
        footer={
          <>
            <Button variant="outline" className={css.modalAction} onClick={closeModal}>
              {t("cancel")}
            </Button>
            {/* Retrying needs an occupant to serve the flow; without one the
             * button would open a flow nobody can answer or cancel. */}
            <Button
              variant="primary"
              className={css.modalAction}
              disabled={!flowAvailable}
              onClick={openDirectoryFlow}
            >
              {t("folderError.retry")}
            </Button>
          </>
        }
      >
        <div className={css.modalError} role="alert">
          {modalError}
        </div>
      </Modal>
    </>
  );
}

/**
 * The conversation empty-state registration: renders the Codex-Desktop-style
 * two-part location + project selector inside the docked composer top cap.
 * @param props - empty-state slot props (owner share + injected creation callback).
 * @returns the two-step picker element.
 */
export function WorkspacePicker(props: WorkspacePickerProps) {
  return <HeroLocationWorkspacePicker {...props} />;
}
