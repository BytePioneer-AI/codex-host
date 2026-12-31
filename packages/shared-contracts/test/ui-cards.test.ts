import { describe, expect, it } from "vitest";
import {
  CLIENT_CHANNEL_METHODS,
  UI_CARDS_CAPABILITY,
  UI_CARDS_DISMISS_METHOD,
  UI_CARDS_GET_METHOD,
  UI_CARDS_LIST_METHOD,
  UI_CARDS_READ_ASSET_METHOD,
  UI_CARDS_RPC_METHODS,
  UI_CARDS_SUBMIT_METHOD,
  UI_CARDS_WITHDRAW_METHOD,
  UI_CARD_ASSET_MEDIA_TYPES,
  UI_CARD_DECIDE_MAX_OPTIONS,
  UI_CARD_DECIDE_MIN_OPTIONS,
  UI_CARD_HTML_MAX_HEIGHT,
  UI_CARD_HTML_MIN_HEIGHT,
  UI_CARD_MAX_ASSET_BYTES,
  UI_CARD_MAX_HTML_BYTES,
  UI_CARD_MAX_NOTE_LENGTH,
  UI_CARD_MAX_SPEC_BYTES,
  UI_CARD_NODE_SOURCE_KIND,
  UI_CARD_RECEIPT_HEADER,
  UI_CARD_SPEC_LIMITS,
  UI_CARD_SPEC_MAX_CHART_POINTS,
  UI_CARD_SPEC_MAX_DEPTH,
  UI_CARD_SPEC_MAX_EXPR_CHARS,
  UI_CARD_SPEC_MAX_NODES,
  UI_CARD_SPEC_MAX_OPTIONS,
  UI_CARD_SPEC_MAX_STATE_KEYS,
  UI_CARD_SPEC_MAX_TABLE_COLUMNS,
  UI_CARD_SPEC_MAX_TABLE_ROWS,
  UI_CARD_WAIT_DEFAULT_SECONDS,
  UI_CARD_WAIT_MAX_SECONDS,
  clientChannelEventSchema,
  groupMessageSchema,
  hostThreadIdSchema,
  parseUiCardReceiptMessage,
  parseUiCardReceiptMessages,
  summarizeUiCardSubmission,
  uiCardAssetIdSchema,
  uiCardDecidePayloadSchema,
  uiCardHtmlPayloadSchema,
  uiCardIdSchema,
  uiCardRecordSchema,
  uiCardSpecPayloadSchema,
  uiCardsSubmitParamsSchema,
  type UiCardRecord,
  type UiCardSpecNode,
} from "../src/index.js";

const NOW = "2026-12-25T09:00:00.000Z";
const THREAD_ID = hostThreadIdSchema.parse("thread-1");
const ROOM_ID = "11111111-1111-4111-8111-111111111111";

function makeDecideCard(overrides: Partial<UiCardRecord> = {}): UiCardRecord {
  return uiCardRecordSchema.parse({
    cardId: "card_decide-1",
    scope: {
      kind: "thread",
      threadId: THREAD_ID,
      turnId: "turn-1",
      anchorAfterItemId: "item-1",
    },
    kind: "decide",
    interactionMode: "blocking",
    status: "pending",
    payload: {
      kind: "decide",
      title: "Pick header layout",
      description: "Compare density and hierarchy",
      defaultMode: "swipe",
      allowNote: true,
      notePlaceholder: "Any extra nuance...",
      options: [
        {
          id: "opt-a",
          label: "Current Header",
          summary: "Compact single-row navigation",
          role: "current",
          preview: {
            kind: "image",
            assetId: "asset_a.png",
            mediaType: "image/png",
            width: 1280,
            height: 720,
            alt: "Current header",
          },
        },
        {
          id: "opt-b",
          label: "Split Breadcrumb",
          summary: "Adds secondary action bar",
          then: "Apply split layout to workspace header",
          recommended: true,
          preview: {
            kind: "html",
            html: "<header>Split layout</header>",
          },
        },
      ],
    },
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  });
}

describe("ui-cards shared contracts", () => {
  it("exports stable constants and registers all RPC methods on ClientChannel", () => {
    expect(UI_CARDS_CAPABILITY).toBe("uiCardsV1");
    expect(UI_CARD_NODE_SOURCE_KIND).toBe("codexhost-ui-card");
    expect(UI_CARDS_RPC_METHODS).toEqual([
      UI_CARDS_LIST_METHOD,
      UI_CARDS_GET_METHOD,
      UI_CARDS_SUBMIT_METHOD,
      UI_CARDS_DISMISS_METHOD,
      UI_CARDS_WITHDRAW_METHOD,
      UI_CARDS_READ_ASSET_METHOD,
    ]);
    for (const method of UI_CARDS_RPC_METHODS) {
      expect(CLIENT_CHANNEL_METHODS).toContain(method);
    }
    expect(UI_CARD_DECIDE_MIN_OPTIONS).toBe(2);
    expect(UI_CARD_DECIDE_MAX_OPTIONS).toBe(4);
    expect(UI_CARD_MAX_HTML_BYTES).toBe(512 * 1024);
    expect(UI_CARD_MAX_ASSET_BYTES).toBe(10 * 1024 * 1024);
    expect(UI_CARD_MAX_NOTE_LENGTH).toBe(4_000);
    expect(UI_CARD_ASSET_MEDIA_TYPES).toEqual([
      "image/png",
      "image/jpeg",
      "image/webp",
      "image/gif",
    ]);
    expect(UI_CARD_HTML_MIN_HEIGHT).toBe(80);
    expect(UI_CARD_HTML_MAX_HEIGHT).toBe(640);
    expect(UI_CARD_WAIT_DEFAULT_SECONDS).toBe(60);
    expect(UI_CARD_WAIT_MAX_SECONDS).toBe(180);
  });

  it("validates decide payloads with 2-4 unique options and both image and html previews", () => {
    const valid = makeDecideCard();
    expect(valid.payload.kind).toBe("decide");

    // 4 options allowed
    const fourOptions = uiCardDecidePayloadSchema.safeParse({
      kind: "decide",
      title: "Four variants",
      defaultMode: "side",
      options: ["a", "b", "c", "d"].map((id) => ({
        id,
        label: `Option ${id.toUpperCase()}`,
        summary: `Summary ${id}`,
        preview: { kind: "html", html: `<div>${id}</div>` },
      })),
    });
    expect(fourOptions.success).toBe(true);

    // <2 options rejected
    const oneOption = uiCardDecidePayloadSchema.safeParse({
      kind: "decide",
      title: "Too few",
      options: [
        {
          id: "only",
          label: "Only",
          summary: "Single option",
          preview: { kind: "image", assetId: "asset-1" },
        },
      ],
    });
    expect(oneOption.success).toBe(false);

    // >4 options rejected
    const fiveOptions = uiCardDecidePayloadSchema.safeParse({
      kind: "decide",
      title: "Too many",
      options: ["1", "2", "3", "4", "5"].map((id) => ({
        id,
        label: `Option ${id}`,
        summary: `Summary ${id}`,
        preview: { kind: "image", assetId: `asset-${id}` },
      })),
    });
    expect(fiveOptions.success).toBe(false);

    // Duplicate option IDs rejected
    const duplicateIds = uiCardDecidePayloadSchema.safeParse({
      kind: "decide",
      title: "Duplicate ids",
      options: [
        {
          id: "dup",
          label: "First",
          summary: "One",
          preview: { kind: "image", assetId: "asset-1" },
        },
        {
          id: "dup",
          label: "Second",
          summary: "Two",
          preview: { kind: "html", html: "<p>Two</p>" },
        },
      ],
    });
    expect(duplicateIds.success).toBe(false);
  });

  it("validates html payloads (passive/blocking) and preserves submittedState on submission", () => {
    const passive = uiCardHtmlPayloadSchema.safeParse({
      kind: "html",
      title: "Interactive chart",
      interactionMode: "passive",
      html: "<main>chart</main>",
      initialHeight: 320,
    });
    expect(passive.success).toBe(true);

    const outOfRangeHeight = uiCardHtmlPayloadSchema.safeParse({
      kind: "html",
      title: "Too tall",
      interactionMode: "blocking",
      html: "<main>form</main>",
      initialHeight: UI_CARD_HTML_MAX_HEIGHT + 1,
    });
    expect(outOfRangeHeight.success).toBe(false);

    const oversizedHtml = uiCardHtmlPayloadSchema.safeParse({
      kind: "html",
      title: "Too big",
      interactionMode: "passive",
      html: "a".repeat(UI_CARD_MAX_HTML_BYTES + 1),
    });
    expect(oversizedHtml.success).toBe(false);

    const submitParams = uiCardsSubmitParamsSchema.parse({
      cardId: "card-html-1",
      submission: {
        kind: "html",
        value: { threshold: 0.75, enabled: true },
        summary: "Threshold set to 0.75",
        submittedState: { sliderPos: 75, toggle: true },
      },
    });
    expect(submitParams.submission).toEqual({
      kind: "html",
      value: { threshold: 0.75, enabled: true },
      summary: "Threshold set to 0.75",
      submittedState: { sliderPos: 75, toggle: true },
    });
  });

  it("stays forward-compatible with extra fields while rejecting path-traversal IDs and mismatched kinds", () => {
    const withFutureField = uiCardRecordSchema.safeParse({
      ...makeDecideCard(),
      futureFlag: "v2-compatible",
    });
    expect(withFutureField.success).toBe(true);

    const mismatchedKind = uiCardRecordSchema.safeParse({
      ...makeDecideCard(),
      kind: "html",
    });
    expect(mismatchedKind.success).toBe(false);

    for (const badId of ["../etc/passwd", "a/b", "a\\b", "..", ".", "", "has space"]) {
      expect(uiCardIdSchema.safeParse(badId).success).toBe(false);
      expect(uiCardAssetIdSchema.safeParse(badId).success).toBe(false);
    }
    expect(uiCardIdSchema.safeParse("card_01.v1-ok").success).toBe(true);
    expect(uiCardAssetIdSchema.safeParse("asset_01.png").success).toBe(true);
  });

  it("keeps groupMessageSchema backward- and forward-compatible with optional uiCardId", () => {
    const baseMessage = {
      roomId: ROOM_ID,
      seq: 1,
      messageId: "msg-1",
      senderType: "agent",
      content: "Please choose an option",
      mentionedMemberIds: [],
      hopCount: 0,
      createdAt: NOW,
    };

    const withoutCard = groupMessageSchema.parse(baseMessage);
    expect(withoutCard.uiCardId).toBeUndefined();

    const withCard = groupMessageSchema.parse({
      ...baseMessage,
      uiCardId: "card_group-1",
    });
    expect(withCard.uiCardId).toBe("card_group-1");
  });

  it("parses ui-cards-changed client channel events", () => {
    const cursor = {
      epoch: "22222222-2222-4222-8222-222222222222",
      sequence: 42,
    };
    const threadEvent = clientChannelEventSchema.parse({
      type: "ui-cards-changed",
      cursor,
      cardId: "card-1",
      threadId: "thread-1",
    });
    expect(threadEvent).toEqual({
      type: "ui-cards-changed",
      cursor,
      cardId: "card-1",
      threadId: "thread-1",
    });

    const roomEvent = clientChannelEventSchema.parse({
      type: "ui-cards-changed",
      cursor,
      cardId: "card-2",
      roomId: ROOM_ID,
    });
    expect(roomEvent.type).toBe("ui-cards-changed");
  });

  it("summarizes card submissions, dismissals, expirations, and pending state as a single line", () => {
    const pending = makeDecideCard();
    expect(summarizeUiCardSubmission(pending)).toBe("Pick header layout");

    const decided = makeDecideCard({
      status: "submitted",
      submittedAt: NOW,
      submission: {
        kind: "decide",
        selectedOptionId: "opt-b",
        note: "Keep spacing\ntight",
      },
    });
    expect(summarizeUiCardSubmission(decided)).toBe("Split Breadcrumb — Keep spacing tight");

    const htmlSubmitted = uiCardRecordSchema.parse({
      cardId: "card-html-2",
      scope: { kind: "thread", threadId: THREAD_ID },
      kind: "html",
      interactionMode: "blocking",
      status: "submitted",
      payload: {
        kind: "html",
        title: "Tune weights",
        interactionMode: "blocking",
        html: "<div />",
      },
      submission: {
        kind: "html",
        value: { alpha: 0.4 },
        summary: "Alpha 0.4\nBeta 0.6",
        submittedState: { alpha: 0.4 },
      },
      createdAt: NOW,
      updatedAt: NOW,
      submittedAt: NOW,
    });
    expect(summarizeUiCardSubmission(htmlSubmitted)).toBe("Alpha 0.4 Beta 0.6");

    const dismissed = makeDecideCard({
      status: "dismissed",
      dismissedReason: "Need a third option",
      dismissedAt: NOW,
    });
    expect(summarizeUiCardSubmission(dismissed)).toBe("Dismissed: Need a third option");

    const expired = makeDecideCard({
      status: "expired",
      expiredReason: "withdrawn",
      expiredAt: NOW,
    });
    expect(summarizeUiCardSubmission(expired)).toBe("Expired (withdrawn)");
  });

  it("parses bare and mailbox-wrapped 1:1 UI Card receipt envelopes without swallowing mixed mail", () => {
    const bareSubmittedText = [
      UI_CARD_RECEIPT_HEADER,
      "cardId: card-df7d3efc",
      "title: 定时任务巡检策略",
      "status: submitted",
      "summary: 每 50 分钟（28 次/天）",
      'value: {"intervalMinutes":50}',
      "summaryLine: 每 50 分钟（28 次/天） · 仅工作日白天执行",
    ].join("\n");
    const submitted = parseUiCardReceiptMessage(bareSubmittedText);
    expect(submitted).toEqual({
      cardId: "card-df7d3efc",
      title: "定时任务巡检策略",
      status: "submitted",
      summary: "每 50 分钟（28 次/天） · 仅工作日白天执行",
    });
    expect(parseUiCardReceiptMessages(bareSubmittedText)).toEqual([submitted]);

    const dismissed = parseUiCardReceiptMessage(
      [
        UI_CARD_RECEIPT_HEADER,
        "cardId: card-2",
        "title: Choose header",
        "status: dismissed",
        "dismissedReason: User dismissed/skipped the card",
        "summaryLine: Dismissed",
      ].join("\n"),
    );
    expect(dismissed).toEqual({
      cardId: "card-2",
      title: "Choose header",
      status: "dismissed",
    });

    // Single receipt wrapped in `[codexhost mailbox]`
    const singleMailbox = [
      "[codexhost mailbox] Messages sent to you while you were busy, oldest first:",
      "",
      "--- From an unidentified sender, sent 3 min ago ---",
      bareSubmittedText,
    ].join("\n");
    expect(parseUiCardReceiptMessage(singleMailbox)).toEqual(submitted);
    expect(parseUiCardReceiptMessages(singleMailbox)).toEqual([submitted]);

    // Multiple consecutive receipts wrapped in one `[codexhost mailbox]`
    const secondReceiptText = [
      UI_CARD_RECEIPT_HEADER,
      "cardId: card-second",
      "title: Theme layout",
      "status: submitted",
      "selectedOptionId: opt-b",
      "selectedLabel: Option B",
      "summaryLine: Option B — Ship with rounded corners",
    ].join("\n");
    const multiMailbox = [
      "[codexhost mailbox] Messages sent to you while you were busy, oldest first:",
      "",
      "--- From an unidentified sender, sent 3 min ago ---",
      bareSubmittedText,
      "",
      "--- From an unidentified sender, sent 12 s ago (merged 2 updates) ---",
      secondReceiptText,
    ].join("\n");
    expect(parseUiCardReceiptMessages(multiMailbox)).toEqual([
      submitted,
      {
        cardId: "card-second",
        title: "Theme layout",
        status: "submitted",
        summary: "Option B — Ship with rounded corners",
      },
    ]);
    expect(parseUiCardReceiptMessage(multiMailbox)).toEqual(submitted);

    // Mixed mailbox containing a receipt and a normal message must NEVER be parsed as receipt-only
    const mixedMailbox = [
      "[codexhost mailbox] Messages sent to you while you were busy, oldest first:",
      "",
      "--- From an unidentified sender, sent 3 min ago ---",
      bareSubmittedText,
      "",
      "--- From [Peer](thread://thread-peer), sent 5 s ago ---",
      "Please also review the follow-up diff.",
    ].join("\n");
    expect(parseUiCardReceiptMessage(mixedMailbox)).toBeNull();
    expect(parseUiCardReceiptMessages(mixedMailbox)).toBeNull();

    // Ordinary mailbox message without any receipt stays null
    const plainMailbox = [
      "[codexhost mailbox] Messages sent to you while you were busy, oldest first:",
      "",
      "--- From [Peer](thread://thread-peer), sent 5 s ago ---",
      "Just checking in.",
    ].join("\n");
    expect(parseUiCardReceiptMessage(plainMailbox)).toBeNull();
    expect(parseUiCardReceiptMessages(plainMailbox)).toBeNull();

    expect(parseUiCardReceiptMessage("hello world")).toBeNull();
    expect(parseUiCardReceiptMessages("hello world")).toBeNull();
  });

  it("validates spec payloads covering all 19 node types and enforces hard resource limits", () => {
    expect(UI_CARD_MAX_SPEC_BYTES).toBe(192 * 1024);
    expect(UI_CARD_SPEC_MAX_NODES).toBe(120);
    expect(UI_CARD_SPEC_MAX_DEPTH).toBe(8);
    expect(UI_CARD_SPEC_MAX_STATE_KEYS).toBe(96);
    expect(UI_CARD_SPEC_MAX_OPTIONS).toBe(64);
    expect(UI_CARD_SPEC_MAX_TABLE_COLUMNS).toBe(16);
    expect(UI_CARD_SPEC_MAX_TABLE_ROWS).toBe(250);
    expect(UI_CARD_SPEC_MAX_CHART_POINTS).toBe(72);
    expect(UI_CARD_SPEC_MAX_EXPR_CHARS).toBe(384);

    const fullPayload = uiCardSpecPayloadSchema.safeParse({
      kind: "spec",
      title: "Cron Simulator",
      description: "Tune cadence and preview load",
      interactionMode: "blocking",
      submitLabel: "Apply Schedule",
      dismissLabel: "Cancel",
      allowDismiss: true,
      initialState: {
        interval: 30,
        weekdaysOnly: true,
        env: "prod",
        tags: ["lint", "test"],
        startDate: "2026-12-25",
        owner: "ops",
        notes: "",
        retries: 3,
      },
      nodes: [
        {
          type: "stack",
          direction: "vertical",
          gap: "md",
          align: "stretch",
          justify: "start",
          children: [
            {
              type: "grid",
              cols: 2,
              gap: "sm",
              children: [
                {
                  type: "metric",
                  label: "Daily Runs",
                  value: "{{round(1440 / interval)}}",
                  delta: "+12%",
                  tone: "accent",
                  caption: "Estimated",
                },
                {
                  type: "progress",
                  label: "Quota",
                  valueExpr: "clamp(1440 / interval, 0, 100)",
                  max: 100,
                  tone: "success",
                },
              ],
            },
            { type: "text", content: "Owner: {{owner}}", variant: "muted" },
            {
              type: "callout",
              title: "Peak hours",
              content: "Weekdays only active",
              tone: "info",
              visibleWhen: { key: "weekdaysOnly", truthy: true },
            },
            { type: "badge", label: "Active", tone: "success" },
            { type: "divider", label: "Parameters" },
            {
              type: "section",
              title: "Controls",
              defaultOpen: true,
              children: [
                {
                  type: "slider",
                  stateKey: "interval",
                  label: "Interval",
                  min: 5,
                  max: 120,
                  step: 5,
                  unit: "m",
                  presets: [{ label: "15m", value: 15 }],
                },
                { type: "switch", stateKey: "weekdaysOnly", label: "Weekdays only" },
                { type: "number", stateKey: "retries", label: "Retries", min: 0, max: 10, step: 1 },
                { type: "input", stateKey: "owner", label: "Owner", required: true, maxLength: 64 },
                { type: "textarea", stateKey: "notes", label: "Notes", rows: 3 },
                {
                  type: "select",
                  stateKey: "env",
                  label: "Environment",
                  display: "segmented",
                  options: [
                    { value: "staging", label: "Staging" },
                    { value: "prod", label: "Production" },
                  ],
                },
                {
                  type: "choice",
                  stateKey: "tags",
                  label: "Checks",
                  multiple: true,
                  options: [
                    { value: "lint", label: "Lint" },
                    { value: "test", label: "Test" },
                  ],
                },
                { type: "date", stateKey: "startDate", label: "Start date", min: "2026-01-01" },
              ],
            },
            {
              type: "table",
              columns: [
                { key: "region", label: "Region", sortable: true },
                { key: "runs", label: "Runs", align: "right", format: "number" },
              ],
              rows: [{ region: "us-east", runs: 48 }],
              searchable: true,
              selectableStateKey: "selectedRegion",
              emptyText: "No regions",
            },
            {
              type: "chart",
              chartType: "bar",
              title: "Hourly Distribution",
              data: [
                { label: "AM", value: 24, tone: "accent" },
                { label: "PM", valueExpr: "round(1440 / interval / 2)", tone: "neutral" },
              ],
              valueSuffix: " runs",
              height: 180,
              visibleWhen: "interval > 0",
            },
          ],
        },
      ],
    });
    expect(fullPayload.success).toBe(true);

    // Node count includes nested children.
    const tooManyNodes = uiCardSpecPayloadSchema.safeParse({
      kind: "spec",
      title: "Too many nodes",
      interactionMode: "passive",
      nodes: Array.from({ length: UI_CARD_SPEC_MAX_NODES + 1 }, (_, index) => ({
        type: "text",
        content: `Row ${index}`,
      })),
    });
    expect(tooManyNodes.success).toBe(false);

    const nestStacks = (levels: number): UiCardSpecNode => {
      let current: UiCardSpecNode = { type: "text", content: "leaf" };
      for (let depth = 1; depth < levels; depth += 1) {
        current = { type: "stack", direction: "vertical", children: [current] };
      }
      return current;
    };
    expect(
      uiCardSpecPayloadSchema.safeParse({
        kind: "spec",
        title: "Depth at limit",
        interactionMode: "passive",
        nodes: [nestStacks(UI_CARD_SPEC_MAX_DEPTH)],
      }).success,
    ).toBe(true);
    expect(
      uiCardSpecPayloadSchema.safeParse({
        kind: "spec",
        title: "Depth over limit",
        interactionMode: "passive",
        nodes: [nestStacks(UI_CARD_SPEC_MAX_DEPTH + 1)],
      }).success,
    ).toBe(false);

    const payload = {
      kind: "spec",
      title: "配额",
      interactionMode: "passive",
      nodes: Array.from({ length: UI_CARD_SPEC_LIMITS.maxNodes }, () => ({
        type: "text",
        content: "",
      })),
    };
    const overhead = new TextEncoder().encode(JSON.stringify(payload)).length;
    payload.nodes[0]!.content = "x".repeat(UI_CARD_MAX_SPEC_BYTES - overhead);
    expect(uiCardSpecPayloadSchema.safeParse(payload).success).toBe(true);
    payload.nodes[0]!.content += "x";
    expect(uiCardSpecPayloadSchema.safeParse(payload).success).toBe(false);

    expect(
      uiCardSpecPayloadSchema.safeParse({
        kind: "spec",
        title: "Too many columns",
        interactionMode: "passive",
        nodes: [
          {
            type: "table",
            columns: Array.from({ length: UI_CARD_SPEC_MAX_TABLE_COLUMNS + 1 }, (_, i) => ({
              key: `c${i}`,
              label: `Col ${i}`,
            })),
            rows: [],
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      uiCardSpecPayloadSchema.safeParse({
        kind: "spec",
        title: "Too many rows",
        interactionMode: "passive",
        nodes: [
          {
            type: "table",
            columns: [{ key: "a", label: "A" }],
            rows: Array.from({ length: UI_CARD_SPEC_MAX_TABLE_ROWS + 1 }, (_, i) => ({ a: i })),
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      uiCardSpecPayloadSchema.safeParse({
        kind: "spec",
        title: "Too many chart points",
        interactionMode: "passive",
        nodes: [
          {
            type: "chart",
            chartType: "line",
            data: Array.from({ length: UI_CARD_SPEC_MAX_CHART_POINTS + 1 }, (_, i) => ({
              label: `P${i}`,
              value: i,
            })),
          },
        ],
      }).success,
    ).toBe(false);

    // Reject forbidden prototype keys in stateKey and initialState
    expect(
      uiCardSpecPayloadSchema.safeParse({
        kind: "spec",
        title: "Bad stateKey",
        interactionMode: "blocking",
        nodes: [{ type: "input", stateKey: "__proto__", label: "Bad" }],
      }).success,
    ).toBe(false);
    expect(
      uiCardSpecPayloadSchema.safeParse({
        kind: "spec",
        title: "Bad initialState",
        interactionMode: "blocking",
        initialState: JSON.parse('{"constructor":"bad"}'),
        nodes: [{ type: "text", content: "hi" }],
      }).success,
    ).toBe(false);
    expect(
      uiCardSpecPayloadSchema.safeParse({
        kind: "spec",
        title: "Bad proto initialState",
        interactionMode: "blocking",
        initialState: JSON.parse('{"__proto__":"bad"}'),
        nodes: [{ type: "text", content: "hi" }],
      }).success,
    ).toBe(false);
  });

  it("validates spec submissions and produces clean single-line summaries without raw JSON braces", () => {
    const submitParams = uiCardsSubmitParamsSchema.parse({
      cardId: "card-spec-1",
      submission: {
        kind: "spec",
        state: {
          interval: 30,
          weekdaysOnly: true,
          env: "prod",
          tags: ["lint", "test"],
          extra: "overflow",
        },
        action: "apply",
      },
    });
    expect(submitParams.submission.kind).toBe("spec");

    const specWithoutSummary = uiCardRecordSchema.parse({
      cardId: "card-spec-1",
      scope: { kind: "thread", threadId: THREAD_ID },
      kind: "spec",
      interactionMode: "blocking",
      status: "submitted",
      payload: {
        kind: "spec",
        title: "Cron Simulator",
        interactionMode: "blocking",
        nodes: [{ type: "text", content: "ok" }],
      },
      submission: submitParams.submission,
      createdAt: NOW,
      updatedAt: NOW,
      submittedAt: NOW,
    });
    const derivedSummary = summarizeUiCardSubmission(specWithoutSummary);
    expect(derivedSummary).toBe(
      "interval=30 · weekdaysOnly=true · env=prod · tags=lint, test · +1",
    );
    expect(derivedSummary).not.toContain("{");

    const specWithSummary = uiCardRecordSchema.parse({
      ...specWithoutSummary,
      submission: {
        kind: "spec",
        state: { interval: 30 },
        summary: "Every 30m\nWeekdays only",
      },
    });
    expect(summarizeUiCardSubmission(specWithSummary)).toBe("Every 30m Weekdays only");
  });
});
