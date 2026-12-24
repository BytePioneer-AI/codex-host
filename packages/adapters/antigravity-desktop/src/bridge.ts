import type {
  HostQuestion,
  HostQuestionResponse,
  HostUsageRequest,
} from "@codexhost/harness-adapter";
import { randomUUID } from "node:crypto";
import { isAbsolute, relative } from "node:path";
import { desktopTransport } from "./desktop-transport.js";
import type { QuestionTarget } from "./native-questions.js";
import { monitorTurn, type Interruption } from "./turn-monitor.js";
import { failure } from "./pipe.js";
import { finishBinding, recheckStop } from "./stop.js";
import { storedSession, recoverThread, submission } from "./submission.js";
import type { Menu } from "./desktop-hub.js";
import { result } from "./receipt.js";
import { snapshotHistory } from "./native-import.js";
import { dataRoot, isId } from "./paths.js";

export type DesktopTurn = {
  legacyTurnKey?: string;
  requestId: string;
  text: string;
  reply: string;
  previousReplies?: string[];
  restartInputStep?: number;
  status: "succeeded" | "failed" | "cancelled";
  error?: string;
  requests?: HostUsageRequest[];
  tools?: string[];
  incompleteUsage?: boolean;
};

export type Start = {
  conversationId?: string;
  cwd: string;
  text: string;
  model?: string;
  planner?: string;
  imported?: boolean;
};
export type Receipt = { conversationId: string; requestId: string };
export type Conversation = { cwd: string; turns: Pick<DesktopTurn, "requestId" | "text">[] };
export type PendingQuestion = {
  target?: QuestionTarget;
  afterStop?: boolean;
  stepIndex: number;
  questions: HostQuestion[];
  respond: (response: HostQuestionResponse) => Promise<void>;
};

export interface Bridge {
  ping(signal?: AbortSignal): Promise<Menu>;
  recoverThread?(): Promise<Receipt | undefined>;
  start(input: Start, signal: AbortSignal, turnId?: string): Promise<Receipt>;
  cancel(requestId: string, signal: AbortSignal, expected?: QuestionTarget): Promise<void>;
  wait(
    requestId: string,
    signal: AbortSignal,
    onTool?: (name: string) => void,
    onQuestion?: (question: PendingQuestion | undefined) => void,
  ): Promise<DesktopTurn>;
  history(conversationId: string, cwd: string, mode?: "align"): Promise<DesktopTurn[]>;
}

export { failure, pipeName } from "./pipe.js";
export function sameDirectory(a: string, b: string) {
  return (
    typeof a === "string" &&
    typeof b === "string" &&
    isAbsolute(a) &&
    isAbsolute(b) &&
    relative(a, b) === ""
  );
}

export async function conversation(
  home: string,
  id: string,
  cwd: string,
  imported = false,
): Promise<Conversation> {
  const data = await storedSession(home, id);
  if (!data && imported) return { cwd, turns: [] };
  if (
    !data ||
    !sameDirectory(data.cwd, cwd) ||
    !Array.isArray(data.turns) ||
    !data.turns.length ||
    data.turns.some((t) => !isId(t.requestId) || typeof t.text !== "string")
  ) {
    throw failure("sessionNotFound");
  }
  return { cwd: data.cwd, turns: data.turns };
}

export async function connect(
  home: string,
  cwd?: string,
  importedId?: string,
  threadId?: string,
): Promise<Bridge> {
  const root = dataRoot(home);
  const live = new Map<
    string,
    { conversationId: string; text: string; cwd: string; interruption?: Interruption }
  >();
  const { control, ping } = desktopTransport(root, cwd, importedId);
  return {
    async recoverThread() {
      if (!threadId || !cwd || importedId) return;
      const found = await recoverThread(home, cwd, threadId);
      if (found) await finishBinding(home, found.requestId, found.conversationId);
      return found;
    },
    ping,
    async start(input, signal, turnId: string = randomUUID()) {
      const entry = submission(home, input, turnId, threadId);
      const recover = async () => {
        const found = await entry.recover(signal);
        if (found && !input.conversationId)
          await finishBinding(home, found.requestId, found.conversationId);
        return found;
      };
      let receipt = await recover();
      if (!receipt) {
        const payload = {
          ...input,
          turnId,
          threadId,
          ...(importedId && importedId === input.conversationId ? { imported: true } : {}),
        };
        try {
          receipt = (await control("/start", payload, signal)) as Receipt;
        } catch (cause) {
          if (signal.aborted) throw cause;
          receipt = await recover();
          if (!receipt) throw cause;
        }
      }
      if (
        !isId(receipt?.conversationId) ||
        !isId(receipt.requestId) ||
        (input.conversationId !== undefined && input.conversationId !== receipt.conversationId)
      ) {
        throw failure("protocolError");
      }
      live.set(receipt.requestId, {
        conversationId: receipt.conversationId,
        text: input.text,
        cwd: input.cwd,
      });
      return receipt;
    },
    async cancel(requestId, signal, expected) {
      const active = live.get(requestId);
      if (!active) throw failure("invalidState");
      const { conversationId, cwd } = active;
      const ack = (await control(
        "/cancel",
        { conversationId, requestId, cwd, expected },
        signal,
      )) as Partial<Receipt>;
      if (ack?.requestId !== requestId || ack.conversationId !== conversationId)
        throw failure("protocolError");
      active.interruption = { target: expected };
    },
    async wait(requestId, signal, onTool, onQuestion) {
      const active = live.get(requestId);
      if (!active) throw failure("invalidState");
      try {
        return await monitorTurn(
          home,
          control,
          { requestId, ...active },
          signal,
          () => active.interruption,
          onTool,
          onQuestion,
        );
      } finally {
        live.delete(requestId);
      }
    },
    async history(conversationId, workspace, mode) {
      if (importedId === conversationId) return snapshotHistory(home, conversationId, mode);
      const data = await conversation(home, conversationId, workspace);
      const history: DesktopTurn[] = [];
      for (const turn of data.turns) {
        const receipt = { conversationId, requestId: turn.requestId };
        let done = await result(root, receipt, turn.text, false);
        if (!done) {
          await recheckStop(home, receipt);
          done = await result(root, receipt, turn.text, false);
        }
        if (!done) throw failure("sessionBusy");
        history.push(done);
      }
      // A Sidecar-only profile can read receipts without access to the App log.
      return snapshotHistory(home, conversationId, mode, history).catch(
        (err: NodeJS.ErrnoException) => {
          if (err.code === "ENOENT") return history;
          throw err;
        },
      );
    },
  };
}
