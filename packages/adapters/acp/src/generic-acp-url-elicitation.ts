import { randomUUID } from "node:crypto";
import {
  CreateElicitationRequest,
  type CompleteElicitationNotification,
  type CreateElicitationResponse,
} from "@agentclientprotocol/sdk";
import type { HostApprovalInteraction, HostInteractionResponse } from "@codexhost/harness-adapter";
import { hostInteractionIdSchema } from "@codexhost/shared-contracts";
import { GenericAcpError } from "./generic-acp-errors.js";
import type { AcpInteractionContext } from "./interactions.js";

const MAX_ELICITATION_URL_LENGTH = 4096;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);

export const URL_ELICITATION_ACTIONS = {
  accept: "accept",
  decline: "decline",
  cancel: "cancel",
} as const;

export interface ProjectUrlElicitationOptions {
  readonly openLocalUrl?: (url: string) => void | Promise<void>;
}

export interface UrlElicitationProjection {
  readonly elicitationId: string;
  readonly url: string;
  readonly host: string;
  readonly interaction: HostApprovalInteraction;
  readonly resolveResponse: (
    response: HostInteractionResponse,
  ) => Promise<CreateElicitationResponse>;
}

export interface RequestUrlElicitationOptions extends ProjectUrlElicitationOptions {
  readonly present: (
    interaction: HostApprovalInteraction,
  ) => Promise<HostInteractionResponse | undefined>;
  readonly tracker?: ElicitationCompletionTracker;
  /** Invoked when `unstable_completeElicitation` auto-completes a pending interaction card. */
  readonly onComplete?: (interaction: HostApprovalInteraction) => void;
}

/**
 * Validates that a URL elicitation target uses either `https:` or a loopback
 * `http://127.0.0.1` / `http://localhost` origin without embedded credentials.
 */
export function validateElicitationUrl(rawUrl: string): URL {
  if (
    typeof rawUrl !== "string" ||
    rawUrl.trim().length === 0 ||
    rawUrl.length > MAX_ELICITATION_URL_LENGTH ||
    CONTROL_CHAR_PATTERN.test(rawUrl)
  ) {
    throw new GenericAcpError("invalidRequest", "Elicitation URL is invalid");
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new GenericAcpError("invalidRequest", "Elicitation URL could not be parsed");
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new GenericAcpError(
      "invalidRequest",
      "Elicitation URL must not contain embedded credentials",
    );
  }

  if (parsed.protocol === "https:") {
    if (!parsed.hostname) {
      throw new GenericAcpError("invalidRequest", "Elicitation HTTPS URL must include a host");
    }
    return parsed;
  }

  if (parsed.protocol === "http:") {
    if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      throw new GenericAcpError(
        "invalidRequest",
        `Elicitation HTTP URL must target localhost or 127.0.0.1 (got "${parsed.hostname}")`,
      );
    }
    return parsed;
  }

  throw new GenericAcpError(
    "invalidRequest",
    `Elicitation URL protocol "${parsed.protocol}" is not allowed`,
  );
}

/**
 * Projects a validated ACP URL-mode `CreateElicitationRequest` into a standard
 * `HostApprovalInteraction` and response resolver.
 */
export function projectUrlElicitation(
  request: CreateElicitationRequest,
  context: AcpInteractionContext,
  options?: ProjectUrlElicitationOptions,
): UrlElicitationProjection {
  if (!CreateElicitationRequest.isUrl(request)) {
    throw new GenericAcpError("invalidRequest", 'Elicitation request must use mode "url"');
  }
  const elicitationId = request.elicitationId.trim();
  if (!elicitationId || CONTROL_CHAR_PATTERN.test(request.elicitationId)) {
    throw new GenericAcpError("invalidRequest", "Elicitation request must include a valid ID");
  }
  const parsed = validateElicitationUrl(request.url);
  const message = request.message.trim();

  const interaction: HostApprovalInteraction = {
    type: "approval",
    interactionId: hostInteractionIdSchema.parse(randomUUID()),
    turnId: context.turnId,
    title: `Open ${parsed.host}`,
    description: message ? `${message}\n\n${parsed.href}` : parsed.href,
    subject: { type: "nativeAction" },
    actions: [
      {
        id: URL_ELICITATION_ACTIONS.accept,
        label: "Open & confirm",
        effect: "allowOnce",
      },
      {
        id: URL_ELICITATION_ACTIONS.decline,
        label: "Decline",
        effect: "deny",
      },
      {
        id: URL_ELICITATION_ACTIONS.cancel,
        label: "Cancel",
        effect: "deny",
      },
    ],
  };

  return {
    elicitationId,
    url: parsed.href,
    host: parsed.host,
    interaction,
    resolveResponse: async (response): Promise<CreateElicitationResponse> => {
      if (response.type !== "approval") {
        return { action: "cancel" };
      }
      if (response.actionId === URL_ELICITATION_ACTIONS.accept) {
        if (options?.openLocalUrl) {
          await options.openLocalUrl(parsed.href);
        }
        return { action: "accept" };
      }
      if (response.actionId === URL_ELICITATION_ACTIONS.decline) {
        return { action: "decline" };
      }
      return { action: "cancel" };
    },
  };
}

/**
 * Tracks pending URL elicitations keyed by `elicitationId` and resolves them automatically
 * when the agent delivers `unstable_completeElicitation` (`elicitation/complete`).
 */
export class ElicitationCompletionTracker {
  readonly #pending = new Map<string, Set<() => void>>();

  track(elicitationId: string, onComplete: () => void): () => void {
    const key = elicitationId.trim();
    if (!key) {
      throw new GenericAcpError("invalidRequest", "elicitationId must be non-empty");
    }
    let listeners = this.#pending.get(key);
    if (!listeners) {
      listeners = new Set();
      this.#pending.set(key, listeners);
    }
    listeners.add(onComplete);

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const current = this.#pending.get(key);
      if (!current) return;
      current.delete(onComplete);
      if (current.size === 0) {
        this.#pending.delete(key);
      }
    };
  }

  complete(notification: CompleteElicitationNotification): boolean {
    if (typeof notification.elicitationId !== "string") return false;
    const key = notification.elicitationId.trim();
    if (!key) return false;
    const listeners = this.#pending.get(key);
    if (!listeners || listeners.size === 0) return false;
    this.#pending.delete(key);
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Isolate per-listener failures so all waiters for this elicitation settle.
      }
    }
    return true;
  }

  has(elicitationId: string): boolean {
    return this.#pending.has(elicitationId.trim());
  }

  get size(): number {
    return this.#pending.size;
  }

  clear(): void {
    this.#pending.clear();
  }
}

/**
 * Runs a full URL-mode elicitation interaction: validates the URL, projects a
 * `HostApprovalInteraction`, optionally invokes `openLocalUrl` on confirmation,
 * and auto-settles when `ElicitationCompletionTracker` receives `completeElicitation`.
 */
export async function requestUrlElicitation(
  request: CreateElicitationRequest,
  context: AcpInteractionContext,
  options: RequestUrlElicitationOptions,
): Promise<CreateElicitationResponse> {
  const projection = projectUrlElicitation(request, context, {
    ...(options.openLocalUrl ? { openLocalUrl: options.openLocalUrl } : {}),
  });

  const autoCompleted = Promise.withResolvers<CreateElicitationResponse>();
  let settled = false;
  const untrack = options.tracker?.track(projection.elicitationId, () => {
    if (settled) return;
    settled = true;
    try {
      options.onComplete?.(projection.interaction);
    } catch {
      // Ignore notification callback failures during auto-completion.
    }
    autoCompleted.resolve({ action: "accept" });
  });

  try {
    const userOutcome = options.present(projection.interaction).then(async (response) => {
      if (settled) return { action: "accept" } satisfies CreateElicitationResponse;
      settled = true;
      if (!response) return { action: "cancel" } satisfies CreateElicitationResponse;
      return projection.resolveResponse(response);
    });
    // Prevent unhandled rejections if auto-completion wins before `present` rejects.
    void userOutcome.catch(() => undefined);
    return await Promise.race([userOutcome, autoCompleted.promise]);
  } finally {
    settled = true;
    untrack?.();
  }
}
