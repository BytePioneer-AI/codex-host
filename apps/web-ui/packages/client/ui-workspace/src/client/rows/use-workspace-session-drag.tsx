import { useEffect, useState, type ReactNode } from "react";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { WorkspaceId } from "@deepseek-ai/dsh-api-workspace-controller/client";
import css from "./WorkspaceBrowser.module.css";

export const WORKSPACE_SESSION_MIME = "application/x-codexhost-workspace-session";

/** Observe row drags without coupling project assignment to manual or section ordering. */
export function useWorkspaceSessionDrag(eligible: ReadonlySet<SessionId>) {
  const [sessionId, setSessionId] = useState<SessionId | null>(null);
  useEffect(() => {
    const start = (event: DragEvent) => {
      const id = event.dataTransfer?.getData(WORKSPACE_SESSION_MIME) as SessionId | undefined;
      const child = event.target instanceof Element && event.target.closest("[data-thread-parent]");
      setSessionId(id && eligible.has(id) && !child ? id : null);
    };
    const clear = () => setSessionId(null);
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") clear();
    };
    window.addEventListener("dragstart", start);
    window.addEventListener("dragend", clear);
    window.addEventListener("blur", clear);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("dragstart", start);
      window.removeEventListener("dragend", clear);
      window.removeEventListener("blur", clear);
      window.removeEventListener("keydown", key);
    };
  }, [eligible]);
  return sessionId;
}

export function WorkspaceSessionDropTarget({
  children,
  sessionId,
  workspaceId,
  onMove,
  onHover,
}: {
  children: ReactNode;
  sessionId: SessionId | null;
  workspaceId: WorkspaceId | null;
  onHover: () => void;
  onMove: (sessionId: SessionId, workspaceId: WorkspaceId | null) => void;
}) {
  const [over, setOver] = useState(false);
  useEffect(() => setOver(false), [sessionId]);
  return (
    <div
      className={over && sessionId ? css.sessionWorkspaceDropTarget : undefined}
      data-workspace-session-drop={over && sessionId ? "true" : undefined}
      onDragOver={
        sessionId
          ? (event) => {
              event.preventDefault();
              event.stopPropagation();
              event.dataTransfer.dropEffect = "move";
              onHover();
              setOver(true);
            }
          : undefined
      }
      onDragLeave={(event) => {
        if (!(
          event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)
        ))
          setOver(false);
      }}
      onDrop={
        sessionId
          ? (event) => {
              event.preventDefault();
              event.stopPropagation();
              setOver(false);
              onMove(sessionId, workspaceId);
            }
          : undefined
      }
    >
      {children}
    </div>
  );
}
