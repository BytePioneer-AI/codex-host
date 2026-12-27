import { MappingStoreError } from "@codexhost/mapping-store";
import type { JsonRpcRequest } from "@codexhost/protocol-core";
import {
  UI_CARDS_DISMISS_METHOD,
  UI_CARDS_GET_METHOD,
  UI_CARDS_LIST_METHOD,
  UI_CARDS_READ_ASSET_METHOD,
  UI_CARDS_SUBMIT_METHOD,
  UI_CARDS_WITHDRAW_METHOD,
  jsonValueSchema,
  uiCardsDismissParamsSchema,
  uiCardsGetParamsSchema,
  uiCardsListParamsSchema,
  uiCardsReadAssetParamsSchema,
  uiCardsSubmitParamsSchema,
  uiCardsWithdrawParamsSchema,
} from "@codexhost/shared-contracts";

import { DelegationControlError } from "./delegation-types.js";
import { rpcEnvelope, rpcError } from "./desktop-rpc.js";
import type { UiCardsService } from "./ui-cards-service.js";

export type UiCardsRpc = Pick<
  UiCardsService,
  "listCards" | "getCard" | "submitCard" | "dismissCard" | "withdrawCard" | "readAsset"
>;

function endpoint<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  invoke: (uiCards: UiCardsRpc, value: T) => Promise<unknown>,
) {
  return (uiCards: UiCardsRpc, params: unknown) => {
    const parsed = schema.safeParse(params);
    if (!parsed.success) {
      throw new DelegationControlError("INVALID_ARGUMENT", "Invalid UI Card request");
    }
    return invoke(uiCards, parsed.data);
  };
}

const handlers = {
  [UI_CARDS_LIST_METHOD]: endpoint(uiCardsListParamsSchema, (uiCards, params) =>
    uiCards.listCards(params),
  ),
  [UI_CARDS_GET_METHOD]: endpoint(uiCardsGetParamsSchema, async (uiCards, params) => ({
    card: await uiCards.getCard(params.cardId),
  })),
  [UI_CARDS_SUBMIT_METHOD]: endpoint(uiCardsSubmitParamsSchema, async (uiCards, params) => ({
    card: await uiCards.submitCard(params.cardId, params.submission),
  })),
  [UI_CARDS_DISMISS_METHOD]: endpoint(uiCardsDismissParamsSchema, async (uiCards, params) => ({
    card: await uiCards.dismissCard(params.cardId, params.reason),
  })),
  [UI_CARDS_WITHDRAW_METHOD]: endpoint(uiCardsWithdrawParamsSchema, async (uiCards, params) => ({
    card: await uiCards.withdrawCard(params.cardId, params.reason),
  })),
  [UI_CARDS_READ_ASSET_METHOD]: endpoint(uiCardsReadAssetParamsSchema, (uiCards, params) =>
    uiCards.readAsset(params.assetId),
  ),
};

export function isUiCardsMethod(method: string): method is keyof typeof handlers {
  return Object.hasOwn(handlers, method);
}

function mappingStoreRpcCode(error: MappingStoreError): number {
  switch (error.code) {
    case "INVALID_RECORD":
    case "UI_CARD_INVALID_SUBMISSION":
    case "UI_CARD_INVALID_ASSET":
      return -32602;
    default:
      return -32000;
  }
}

export async function handleUiCardsRequest(request: JsonRpcRequest, uiCards: UiCardsRpc) {
  const { method } = request;
  if (!isUiCardsMethod(method)) return rpcError(request, -32601, "Unknown UI Card method");
  try {
    return rpcEnvelope(request, {
      result: jsonValueSchema.parse(await handlers[method](uiCards, request.params ?? {})),
    });
  } catch (error) {
    if (error instanceof DelegationControlError) {
      const code = error.code === "INVALID_ARGUMENT" ? -32602 : -32000;
      if (error.details !== undefined) {
        return rpcEnvelope(request, {
          error: {
            code,
            message: error.message,
            data: jsonValueSchema.parse(error.details),
          },
        });
      }
      return rpcError(request, code, error.message);
    }
    if (error instanceof MappingStoreError) {
      return rpcEnvelope(request, {
        error: {
          code: mappingStoreRpcCode(error),
          message: error.message,
          data: { code: error.code },
        },
      });
    }
    throw error;
  }
}
