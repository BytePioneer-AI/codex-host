import { MappingStoreError } from "@codexhost/mapping-store";
import {
  hostThreadIdSchema,
  uiCardIdSchema,
  type HostThreadId,
  type UiCardRecord,
} from "@codexhost/shared-contracts";

import { DelegationControlError, type DelegationCallerAuthContext } from "./delegation-types.js";
import type {
  CreateDecideCardInput,
  CreateHtmlCardInput,
  CreateSpecCardInput,
  UiCardsService,
} from "./ui-cards-service.js";

export const UI_CARDS_CLI_CREATE = "/v1/ui-cards/create";
export const UI_CARDS_CLI_WAIT = "/v1/ui-cards/wait";
export const UI_CARDS_CLI_WITHDRAW = "/v1/ui-cards/withdraw";
export const UI_CARDS_CLI_GET_PREFIX = "/v1/ui-cards/";

export type UiCardsCliApi = Pick<
  UiCardsService,
  | "createDecideCard"
  | "createHtmlCard"
  | "createSpecCard"
  | "waitForCard"
  | "withdrawCard"
  | "getCard"
>;

function invalid(message: string): DelegationControlError {
  return new DelegationControlError("INVALID_ARGUMENT", message);
}

function forbidden(message: string): DelegationControlError {
  return new DelegationControlError("FORBIDDEN", message);
}

function resolveManagedThreadId(
  rawThreadId: unknown,
  callerAuth?: DelegationCallerAuthContext,
): HostThreadId {
  if (!callerAuth || callerAuth.kind !== "agent") {
    throw forbidden("UI Cards CLI is only available inside a CodexHost-managed session");
  }
  const candidate =
    typeof rawThreadId === "string" && rawThreadId.trim().length > 0
      ? rawThreadId.trim()
      : callerAuth.boundThreadId;
  if (!candidate) {
    throw forbidden("UI Cards CLI requires a valid managed CODEXHOST_THREAD_ID");
  }
  if (callerAuth.boundThreadId && callerAuth.boundThreadId !== candidate) {
    throw forbidden("threadId does not match the authenticated CodexHost session");
  }
  const parsed = hostThreadIdSchema.safeParse(candidate);
  if (!parsed.success) {
    throw invalid("threadId is invalid");
  }
  return parsed.data;
}

function wrapStoreError(error: unknown): never {
  if (error instanceof DelegationControlError) throw error;
  if (error instanceof MappingStoreError) {
    if (error.code === "UI_CARD_NOT_FOUND") {
      throw new DelegationControlError("THREAD_NOT_FOUND", error.message, { code: error.code });
    }
    if (error.code === "UI_CARD_NOT_PENDING") {
      throw new DelegationControlError("CONFLICT", error.message, { code: error.code });
    }
    throw new DelegationControlError("INVALID_ARGUMENT", error.message, { code: error.code });
  }
  throw error;
}

export function isUiCardsControlPostRoute(route: string | undefined): boolean {
  return (
    route === UI_CARDS_CLI_CREATE || route === UI_CARDS_CLI_WAIT || route === UI_CARDS_CLI_WITHDRAW
  );
}

export function parseUiCardsGetRoute(rawUrl: string | undefined): {
  readonly cardId: string;
  readonly threadId?: string | undefined;
} | null {
  if (!rawUrl) return null;
  let url: URL;
  try {
    url = new URL(rawUrl, "http://127.0.0.1");
  } catch {
    return null;
  }
  if (!url.pathname.startsWith(UI_CARDS_CLI_GET_PREFIX)) return null;
  const suffix = url.pathname.slice(UI_CARDS_CLI_GET_PREFIX.length);
  if (
    !suffix ||
    suffix.includes("/") ||
    suffix === "create" ||
    suffix === "wait" ||
    suffix === "withdraw"
  ) {
    return null;
  }
  let cardId: string;
  try {
    cardId = decodeURIComponent(suffix);
  } catch {
    return null;
  }
  const threadId = url.searchParams.get("threadId") ?? undefined;
  return { cardId, threadId };
}

function assertBoundThreadOwnsCard(
  card: UiCardRecord,
  callerAuth?: DelegationCallerAuthContext,
): void {
  const boundThreadId = callerAuth?.kind === "agent" ? callerAuth.boundThreadId : undefined;
  if (!boundThreadId) return;
  const ownerThreadId =
    card.scope.kind === "thread" ? card.scope.threadId : card.scope.senderThreadId;
  if (ownerThreadId !== boundThreadId) {
    throw forbidden("UI card does not belong to the authenticated CodexHost session");
  }
}

export async function routeUiCardsPostRequest(
  uiCards: UiCardsCliApi | undefined,
  route: string,
  body: Record<string, unknown>,
  callerAuth?: DelegationCallerAuthContext,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!uiCards) {
    throw new DelegationControlError(
      "UNSUPPORTED",
      "UI Cards are unavailable on this Host Runtime",
    );
  }
  const threadId = resolveManagedThreadId(body.threadId, callerAuth);
  try {
    if (route === UI_CARDS_CLI_CREATE) {
      if (body.kind === "decide") {
        const card = await uiCards.createDecideCard({
          ...(body as unknown as Omit<CreateDecideCardInput, "threadId">),
          threadId,
        });
        return { card };
      }
      if (body.kind === "html") {
        const card = await uiCards.createHtmlCard({
          ...(body as unknown as Omit<CreateHtmlCardInput, "threadId">),
          threadId,
        });
        return { card };
      }
      if (body.kind === "spec") {
        const card = await uiCards.createSpecCard({
          ...(body as unknown as Omit<CreateSpecCardInput, "threadId">),
          threadId,
        });
        return { card };
      }
      throw invalid("kind must be 'decide', 'html', or 'spec'");
    }
    if (route === UI_CARDS_CLI_WAIT) {
      const parsedId = uiCardIdSchema.safeParse(body.cardId);
      if (!parsedId.success) throw invalid("cardId is invalid");
      const timeoutSeconds = body.timeoutSeconds;
      if (
        timeoutSeconds !== undefined &&
        (typeof timeoutSeconds !== "number" ||
          !Number.isFinite(timeoutSeconds) ||
          timeoutSeconds <= 0)
      ) {
        throw invalid("timeoutSeconds must be a positive number");
      }
      const existing = await uiCards.getCard(parsedId.data);
      if (!existing) {
        throw new DelegationControlError("THREAD_NOT_FOUND", `UI card not found: ${parsedId.data}`);
      }
      assertBoundThreadOwnsCard(existing, callerAuth);
      return await uiCards.waitForCard(parsedId.data, timeoutSeconds, signal);
    }
    if (route === UI_CARDS_CLI_WITHDRAW) {
      const parsedId = uiCardIdSchema.safeParse(body.cardId);
      if (!parsedId.success) throw invalid("cardId is invalid");
      if (body.reason !== undefined && typeof body.reason !== "string") {
        throw invalid("reason must be a string");
      }
      const existing = await uiCards.getCard(parsedId.data);
      if (!existing) {
        throw new DelegationControlError("THREAD_NOT_FOUND", `UI card not found: ${parsedId.data}`);
      }
      assertBoundThreadOwnsCard(existing, callerAuth);
      const card = await uiCards.withdrawCard(parsedId.data, body.reason);
      return { card };
    }
    throw invalid("Unknown UI Cards route");
  } catch (error) {
    wrapStoreError(error);
  }
}

export async function routeUiCardsGetRequest(
  uiCards: UiCardsCliApi | undefined,
  route: { readonly cardId: string; readonly threadId?: string | undefined },
  callerAuth?: DelegationCallerAuthContext,
): Promise<unknown> {
  if (!uiCards) {
    throw new DelegationControlError(
      "UNSUPPORTED",
      "UI Cards are unavailable on this Host Runtime",
    );
  }
  resolveManagedThreadId(route.threadId, callerAuth);
  const parsedId = uiCardIdSchema.safeParse(route.cardId);
  if (!parsedId.success) throw invalid("cardId is invalid");
  try {
    const card = await uiCards.getCard(parsedId.data);
    if (!card) {
      throw new DelegationControlError("THREAD_NOT_FOUND", `UI card not found: ${parsedId.data}`);
    }
    assertBoundThreadOwnsCard(card, callerAuth);
    return { card };
  } catch (error) {
    wrapStoreError(error);
  }
}
