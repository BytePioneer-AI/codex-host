import { describe, expect, it } from "vitest";
import { parseUiCardsGetRoute } from "../src/ui-cards-control-routes.js";

describe("parseUiCardsGetRoute", () => {
  it("parses normal card IDs, encoded characters, and threadId query params", () => {
    expect(parseUiCardsGetRoute("/v1/ui-cards/card-123")).toEqual({
      cardId: "card-123",
      threadId: undefined,
    });
    expect(parseUiCardsGetRoute("/v1/ui-cards/card%20123?threadId=thread-1")).toEqual({
      cardId: "card 123",
      threadId: "thread-1",
    });
  });

  it("rejects empty, reserved, and nested paths", () => {
    expect(parseUiCardsGetRoute(undefined)).toBeNull();
    expect(parseUiCardsGetRoute("")).toBeNull();
    expect(parseUiCardsGetRoute("/v1/ui-cards/")).toBeNull();
    expect(parseUiCardsGetRoute("/v1/ui-cards/create")).toBeNull();
    expect(parseUiCardsGetRoute("/v1/ui-cards/wait")).toBeNull();
    expect(parseUiCardsGetRoute("/v1/ui-cards/withdraw")).toBeNull();
    expect(parseUiCardsGetRoute("/v1/ui-cards/card-1/extra")).toBeNull();
    expect(parseUiCardsGetRoute("/v1/other/card-1")).toBeNull();
  });

  it("returns null for malformed percent-encoding and malformed raw URLs", () => {
    expect(parseUiCardsGetRoute("/v1/ui-cards/%E0%A4%A")).toBeNull();
    expect(parseUiCardsGetRoute("/v1/ui-cards/%ZZ")).toBeNull();
    expect(parseUiCardsGetRoute("http://[invalid/v1/ui-cards/card-1")).toBeNull();
  });
});
