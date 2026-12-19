/** Room Tasks list and mutation state for the group header. */
import { useCallback, useEffect, useRef, useState } from "react";
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import type { RoomTaskDraft, RoomTasksResult } from "@codexhost/shared-contracts";
import { callRoomTasks, isRoomTasksUnsupportedError } from "./room-tasks-api.ts";
import {
  classifyRoomTasksFailure,
  emptyRoomTasksResult,
  isRoomTasksSupportedRoomId,
  type RoomTasksAvailability,
} from "./room-tasks-model.ts";

export interface RoomTasksController {
  readonly availability: RoomTasksAvailability;
  readonly result: RoomTasksResult;
  readonly error: string | null;
  readonly busyTaskId: string | null;
  readonly creating: boolean;
  reload: () => Promise<void>;
  create: (sourceSeq: number, draft: RoomTaskDraft) => Promise<boolean>;
  edit: (taskId: string, draft: RoomTaskDraft) => Promise<boolean>;
  start: (taskId: string) => Promise<boolean>;
  refresh: (taskId: string) => Promise<boolean>;
  stop: (taskId: string) => Promise<boolean>;
  accept: (taskId: string, evidence: string) => Promise<boolean>;
}

export function useRoomTasks(roomId: string): RoomTasksController {
  const supported = isRoomTasksSupportedRoomId(roomId);
  const [availability, setAvailability] = useState<RoomTasksAvailability>(
    supported ? "loading" : "unavailable",
  );
  const [result, setResult] = useState<RoomTasksResult>(() => emptyRoomTasksResult(roomId));
  const [error, setError] = useState<string | null>(null);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const roomIdRef = useRef(roomId);
  roomIdRef.current = roomId;
  const seqRef = useRef(0);
  const resultRef = useRef(result);
  resultRef.current = result;
  const busyRef = useRef(false);

  const applyResult = useCallback((next: RoomTasksResult, targetRoomId: string): void => {
    if (
      roomIdRef.current !== targetRoomId ||
      next.roomId !== targetRoomId ||
      (resultRef.current.roomId === targetRoomId && resultRef.current.revision > next.revision)
    )
      return;
    resultRef.current = next;
    setResult(next);
    setAvailability("ready");
    setError(null);
  }, []);

  const fail = useCallback((err: unknown, targetRoomId: string): void => {
    if (roomIdRef.current !== targetRoomId) return;
    if (isRoomTasksUnsupportedError(err) || classifyRoomTasksFailure(err) === "unsupported") {
      setAvailability("unavailable");
      setError(null);
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    setAvailability((prev) => (prev === "ready" ? "ready" : "error"));
    setError(message);
  }, []);

  const reload = useCallback(async (): Promise<void> => {
    const targetRoomId = roomId;
    if (!isRoomTasksSupportedRoomId(targetRoomId)) {
      setAvailability("unavailable");
      setResult(emptyRoomTasksResult(targetRoomId));
      setError(null);
      return;
    }
    const seq = ++seqRef.current;
    setAvailability((prev) => (prev === "ready" ? "ready" : "loading"));
    try {
      const next = await callRoomTasks({ roomId: targetRoomId, action: "list" });
      if (seqRef.current !== seq || roomIdRef.current !== targetRoomId) return;
      applyResult(next, targetRoomId);
    } catch (err: unknown) {
      if (seqRef.current !== seq || roomIdRef.current !== targetRoomId) return;
      fail(err, targetRoomId);
    }
  }, [applyResult, fail, roomId]);

  useEffect(() => {
    setResult(emptyRoomTasksResult(roomId));
    setBusyTaskId(null);
    setCreating(false);
    busyRef.current = false;
    setError(null);
    setAvailability(isRoomTasksSupportedRoomId(roomId) ? "loading" : "unavailable");
    void reload();
  }, [reload, roomId]);

  const mutate = useCallback(
    async (
      taskId: string | null,
      run: (revision: number) => Promise<RoomTasksResult>,
    ): Promise<boolean> => {
      const targetRoomId = roomIdRef.current;
      if (
        availability !== "ready" ||
        resultRef.current.roomId !== targetRoomId ||
        resultRef.current.readOnly ||
        busyRef.current
      )
        return false;
      ++seqRef.current;
      busyRef.current = true;
      if (taskId !== null) setBusyTaskId(taskId);
      else setCreating(true);
      try {
        const next = await run(resultRef.current.revision);
        applyResult(next, targetRoomId);
        return true;
      } catch (err: unknown) {
        fail(err, targetRoomId);
        return false;
      } finally {
        if (roomIdRef.current === targetRoomId) {
          busyRef.current = false;
          setBusyTaskId(null);
          setCreating(false);
        }
      }
    },
    [applyResult, availability, fail],
  );

  const create = useCallback(
    (sourceSeq: number, draft: RoomTaskDraft) =>
      mutate(null, (revision) =>
        callRoomTasks({
          roomId: roomIdRef.current,
          revision,
          action: "create",
          sourceSeq,
          draft,
        }),
      ),
    [mutate],
  );

  const edit = useCallback(
    (taskId: string, draft: RoomTaskDraft) =>
      mutate(taskId, (revision) =>
        callRoomTasks({
          roomId: roomIdRef.current,
          revision,
          action: "edit",
          taskId,
          draft,
        }),
      ),
    [mutate],
  );

  const start = useCallback(
    (taskId: string) =>
      mutate(taskId, (revision) =>
        callRoomTasks({
          roomId: roomIdRef.current,
          revision,
          action: "start",
          taskId,
          requestId: randomUUID(),
        }),
      ),
    [mutate],
  );

  const refresh = useCallback(
    (taskId: string) =>
      mutate(taskId, (revision) =>
        callRoomTasks({
          roomId: roomIdRef.current,
          revision,
          action: "refresh",
          taskId,
        }),
      ),
    [mutate],
  );

  const stop = useCallback(
    (taskId: string) =>
      mutate(taskId, (revision) =>
        callRoomTasks({
          roomId: roomIdRef.current,
          revision,
          action: "stop",
          taskId,
        }),
      ),
    [mutate],
  );

  const accept = useCallback(
    (taskId: string, evidence: string) =>
      mutate(taskId, (revision) =>
        callRoomTasks({
          roomId: roomIdRef.current,
          revision,
          action: "accept",
          taskId,
          evidence,
        }),
      ),
    [mutate],
  );

  return {
    availability,
    result,
    error,
    busyTaskId,
    creating,
    reload,
    create,
    edit,
    start,
    refresh,
    stop,
    accept,
  };
}
