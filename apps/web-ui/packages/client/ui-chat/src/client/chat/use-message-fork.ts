/**
 * Session-scoped fork state so in-flight branch creation survives virtual-row
 * unmounts and prevents concurrent forks across turns of the same session.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { ChatViewInjected, MessageForkController } from "../contract/slots.ts";

export interface UseMessageForkOptions {
  readonly sessionId: string;
  readonly forkAt: ChatViewInjected["forkAt"];
}

/** Own session-level fork pending and error state above virtualized turn tails. */
export function useMessageFork({
  sessionId,
  forkAt,
}: UseMessageForkOptions): MessageForkController | undefined {
  const [pendingSeq, setPendingSeq] = useState<number | null>(null);
  const [error, setError] = useState<{ readonly seq: number; readonly message: string } | null>(
    null,
  );
  const pendingRef = useRef(false);
  const epochRef = useRef(0);
  const forkAtRef = useRef(forkAt);
  forkAtRef.current = forkAt;

  // Invalidate in-flight replies when switching sessions or toggling fork support.
  const resetKey = `${sessionId}:${Boolean(forkAt)}`;
  const prevResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    epochRef.current += 1;
    pendingRef.current = false;
    setPendingSeq(null);
    setError(null);
  }, [resetKey]);

  // Prevent post-unmount state updates if the view unmounts while a fork is pending.
  useEffect(
    () => () => {
      epochRef.current += 1;
      pendingRef.current = false;
    },
    [],
  );

  return useMemo<MessageForkController | undefined>(() => {
    if (forkAt === undefined) return undefined;
    return {
      pendingSeq,
      error,
      fork(seq) {
        const invoke = forkAtRef.current;
        if (invoke === undefined || pendingRef.current) return;
        const epoch = epochRef.current;
        pendingRef.current = true;
        setPendingSeq(seq);
        setError(null);
        void Promise.resolve()
          .then(() => invoke(seq))
          .catch((err: unknown) => {
            if (epoch !== epochRef.current) return;
            const message = err instanceof Error ? err.message : String(err);
            setError({ seq, message });
          })
          .finally(() => {
            if (epoch !== epochRef.current) return;
            pendingRef.current = false;
            setPendingSeq(null);
          });
      },
    };
  }, [forkAt, pendingSeq, error]);
}
