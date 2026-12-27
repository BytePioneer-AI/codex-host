import type {
  UsageStatisticsResult,
  UsageStatisticsSession,
  UsageStatisticsSubagent,
} from "@codexhost/shared-contracts";

import { h } from "../dom.js";
import type { ConsoleMessages } from "../messages.js";
import { createRendererSettingsIcon } from "../../settings/icons.js";
import {
  attachSlidingIndicator,
  dataTable,
  focusKey,
  type Column,
  type DataTableSubRow,
  type TableState,
} from "./controls.js";
import {
  allUnpriced,
  cost,
  fill,
  measured,
  tokensWithoutCache,
  type Measure,
  type Totals,
} from "./format.js";

const UNKNOWN = "\u0000unknown";

function keyOf(value: string | null): string {
  return value ?? UNKNOWN;
}

export interface SessionsPanelRenderInput {
  readonly document: Document;
  readonly data: UsageStatisticsResult;
  readonly messages: ConsoleMessages["usageStatistics"];
  readonly locale: string;
  readonly timeZone: string;
  readonly measure: Measure;
  readonly sessionsTab: "sessions" | "recent";
  readonly includeSubagents: boolean;
  readonly expandedSessions: Set<string>;
  readonly tableStates: Record<"sessions" | "recent", TableState>;
  readonly sessionLimit: number;
  readonly copiedSession: string | null;
  readonly dateTime: Intl.DateTimeFormat;
  readonly signal: AbortSignal;
  readonly count: (value: number) => string;
  readonly tokenCount: (totals: Totals, value: number) => string;
  readonly measureLabel: (measure: Measure) => string;
  readonly harnessName: (id: string) => string;
  readonly modelName: (key: string, harness?: string) => string;
  readonly projectName: (key: string) => string;
  readonly rowFilter: (field: "project", key: string, label: string, title?: string) => HTMLElement;
  readonly onCopySession: (sessionId: string, compositeId: string) => void;
  readonly onOpenReceipt: (session: UsageStatisticsSession) => void;
  readonly onSelectTab: (tab: "sessions" | "recent") => void;
  readonly onToggleIncludeSubagents: () => void;
  readonly onToggleExpandSession: (compositeId: string) => void;
  readonly onTableState: (tab: "sessions" | "recent", state: TableState) => void;
}

function subagentAsSession(sub: UsageStatisticsSubagent): UsageStatisticsSession {
  return {
    harness: sub.harness,
    sessionId: sub.sessionId,
    project: sub.project,
    ...(sub.title ? { title: sub.title } : {}),
    ...(sub.incomplete ? { incomplete: true } : {}),
    models: sub.models,
    firstAtMs: sub.firstAtMs,
    lastAtMs: sub.lastAtMs,
    requests: sub.requests,
    inputTokens: sub.inputTokens,
    cachedInputTokens: sub.cachedInputTokens,
    cacheWriteInputTokens: sub.cacheWriteInputTokens,
    cacheKnownInputTokens: sub.cacheKnownInputTokens,
    cacheHitCachedInputTokens: sub.cacheHitCachedInputTokens,
    cacheHitInputTokens: sub.cacheHitInputTokens,
    outputTokens: sub.outputTokens,
    reasoningOutputTokens: sub.reasoningOutputTokens,
    costUsd: sub.costUsd,
    unpricedRequests: sub.unpricedRequests,
    unmeteredRequests: sub.unmeteredRequests,
  };
}

export function renderSessionsPanelView(input: SessionsPanelRenderInput): HTMLElement {
  const {
    document,
    data,
    messages,
    measure,
    includeSubagents,
    expandedSessions,
    copiedSession,
    dateTime,
    signal,
    count,
    tokenCount,
    measureLabel,
    harnessName,
    modelName,
    projectName,
    rowFilter,
  } = input;

  const hasRecent = data.recentSessions !== undefined;
  const activeTab: "sessions" | "recent" =
    hasRecent && input.sessionsTab === "recent" ? "recent" : "sessions";
  const rows = activeTab === "recent" ? (data.recentSessions ?? []) : data.sessions;
  const tableKey = activeTab;

  const formatModels = (models: readonly string[], harness: string): string =>
    models.length === 0
      ? messages.unknownModel
      : models.length === 1
        ? modelName(models[0] ?? "", harness)
        : `${modelName(models[0] ?? "", harness)} +${models.length - 1}`;

  const renderCopyTitle = (
    harness: string,
    sessionId: string,
    title: string | undefined,
    focusPrefix: string,
  ): HTMLButtonElement => {
    const id = `${harness}:${sessionId}`;
    const label = title || messages.untitledSession;
    const copy = focusKey(
      h(
        document,
        "button",
        {
          type: "button",
          className: "console-usage-link console-usage-copy is-title",
          title: `${label} · ${messages.copyId}: ${sessionId}`,
          "data-copy-session": id,
          "data-copy-label": label,
        },
        copiedSession === id ? messages.copied : label,
      ),
      `${focusPrefix}:copy:${id}`,
    );
    copy.addEventListener("click", () => {
      input.onCopySession(sessionId, id);
    });
    return copy;
  };

  const renderReceiptButton = (
    session: UsageStatisticsSession,
    focusPrefix: string,
  ): HTMLButtonElement => {
    const id = `${session.harness}:${session.sessionId}`;
    const trigger = focusKey(
      h(
        document,
        "button",
        {
          type: "button",
          className: "console-usage-session-receipt",
          title: messages.receipt.trigger,
          "aria-label": `${messages.receipt.trigger}: ${session.title || messages.untitledSession}`,
          "data-session-receipt": id,
        },
        createRendererSettingsIcon("receipt", 13),
        h(document, "span", {}, messages.receipt.sessionTrigger),
      ),
      `${focusPrefix}:receipt:${id}`,
    );
    trigger.addEventListener("click", () => {
      input.onOpenReceipt(session);
    });
    return trigger;
  };

  const hasExpandableSubagents = (row: UsageStatisticsSession): boolean =>
    Boolean(
      includeSubagents &&
      ((row.subagents && row.subagents.length > 0) ||
        (row.missingSubagentCount !== undefined && row.missingSubagentCount > 0)),
    );

  const columns: Column<UsageStatisticsSession>[] = [
    {
      key: "session",
      label: messages.session,
      sort: (row) => row.title ?? row.sessionId,
      cell: (row) => {
        const project = keyOf(row.project);
        const id = `${row.harness}:${row.sessionId}`;
        const label = row.title || messages.untitledSession;
        const copy = renderCopyTitle(row.harness, row.sessionId, row.title, tableKey);
        const expandable = hasExpandableSubagents(row);
        const expanded = expandable && expandedSessions.has(id);

        const titleRow = h(document, "span", { className: "console-usage-session-head" });
        if (expandable) {
          const toggle = focusKey(
            h(
              document,
              "button",
              {
                type: "button",
                className: "console-usage-tree-toggle",
                "aria-expanded": expanded ? "true" : "false",
                "aria-label": fill(
                  expanded ? messages.collapseSubagents : messages.expandSubagents,
                  { name: label },
                ),
                "data-expand-session": id,
              },
              createRendererSettingsIcon(expanded ? "chevron-down" : "chevron-right", 13),
            ),
            `${tableKey}:expand:${id}`,
          );
          toggle.addEventListener("click", () => {
            input.onToggleExpandSession(id);
          });
          titleRow.append(toggle);
        }
        titleRow.append(copy);

        const subagentCount = row.subagentCount ?? row.subagents?.length ?? 0;
        if (includeSubagents && subagentCount > 0) {
          titleRow.append(
            h(
              document,
              "span",
              {
                className: "console-usage-subagent-pill",
                title: fill(messages.subagentsCount, { count: count(subagentCount) }),
                "data-subagent-count": String(subagentCount),
              },
              fill(messages.subagentsBadge, { count: count(subagentCount) }),
            ),
          );
        }
        if (includeSubagents && row.subagentIncomplete) {
          titleRow.append(
            h(
              document,
              "span",
              {
                className: "console-badge is-warn",
                title: messages.subagentIncompleteDetail,
                "data-subagent-incomplete": "true",
              },
              messages.subagentIncomplete,
            ),
          );
        }

        return h(
          document,
          "span",
          {
            className: expandable ? "console-usage-session is-expandable" : "console-usage-session",
          },
          titleRow,
          rowFilter("project", project, projectName(project), row.project ?? undefined),
        );
      },
    },
    {
      key: "harness",
      label: messages.harness,
      sort: (row) => harnessName(row.harness),
      cell: (row) => harnessName(row.harness),
    },
    {
      key: "model",
      label: messages.model,
      cell: (row) => formatModels(row.models, row.harness),
    },
    {
      key: "last",
      label: messages.lastActive,
      sort: (row) => row.lastAtMs,
      cell: (row) => dateTime.format(new Date(row.lastAtMs)),
    },
    {
      key: "measure",
      label: measureLabel(measure),
      sort: (row) => (measure === "cost" && allUnpriced(row) ? -1 : measured(row, measure)),
      cell: (row) => (measure === "cost" ? cost(row) : tokenCount(row, measured(row, measure))),
    },
    ...(measure === "tokens"
      ? []
      : [
          {
            key: "tokens",
            label: messages.tokens,
            title: messages.tokensNote,
            sort: tokensWithoutCache,
            cell: (row: UsageStatisticsSession) => tokenCount(row, tokensWithoutCache(row)),
          },
        ]),
    ...(measure === "cost"
      ? []
      : [
          {
            key: "cost",
            label: messages.cost,
            sort: (row: UsageStatisticsSession) => (allUnpriced(row) ? -1 : row.costUsd),
            cell: (row: UsageStatisticsSession) => cost(row),
          },
        ]),
    {
      key: "receipt",
      label: "",
      className: "console-usage-table__action",
      cell: (row) => renderReceiptButton(row, tableKey),
    },
  ];

  const subRowsFor = (row: UsageStatisticsSession): readonly DataTableSubRow[] | undefined => {
    const id = `${row.harness}:${row.sessionId}`;
    if (!hasExpandableSubagents(row) || !expandedSessions.has(id)) return undefined;
    const out: DataTableSubRow[] = [];

    if (row.selfTotals) {
      const selfTotals = row.selfTotals;
      const selfHasRequests = selfTotals.requests > 0;
      const selfCell = h(
        document,
        "span",
        { className: "console-usage-subrow-indent", style: "--tree-depth: 1" },
        h(document, "span", { className: "console-usage-subrow-self-label" }, messages.thisSession),
        selfTotals.unpricedRequests > 0
          ? h(
              document,
              "span",
              { className: "console-badge is-warn" },
              fill(messages.unpriced, { count: count(selfTotals.unpricedRequests) }),
            )
          : null,
      );
      out.push({
        className: "console-usage-subrow is-self",
        cells: {
          session: selfCell,
          harness: harnessName(row.harness),
          model: "—",
          last: "—",
          measure: selfHasRequests
            ? measure === "cost"
              ? cost(selfTotals)
              : tokenCount(selfTotals, measured(selfTotals, measure))
            : "—",
          tokens: selfHasRequests ? tokenCount(selfTotals, tokensWithoutCache(selfTotals)) : "—",
          cost: selfHasRequests ? cost(selfTotals) : "—",
          receipt: "",
        },
      });
    }

    for (const sub of row.subagents ?? []) {
      const project = keyOf(sub.project);
      const copy = renderCopyTitle(sub.harness, sub.sessionId, sub.title, `${tableKey}:sub`);
      const head = h(document, "span", { className: "console-usage-session-head" }, copy);
      if (sub.incomplete || sub.unpricedRequests > 0) {
        head.append(
          h(
            document,
            "span",
            {
              className: "console-badge is-warn",
              title: messages.subagentIncompleteDetail,
            },
            sub.unpricedRequests > 0
              ? fill(messages.unpriced, { count: count(sub.unpricedRequests) })
              : messages.subagentIncomplete,
          ),
        );
      }
      const indent = h(
        document,
        "span",
        {
          className: "console-usage-subrow-indent",
          style: `--tree-depth: ${Math.min(6, Math.max(1, sub.depth))}`,
        },
        h(
          document,
          "span",
          { className: "console-usage-session" },
          head,
          rowFilter("project", project, projectName(project), sub.project ?? undefined),
        ),
      );
      out.push({
        className: "console-usage-subrow",
        cells: {
          session: indent,
          harness: harnessName(sub.harness),
          model: formatModels(sub.models, sub.harness),
          last: dateTime.format(new Date(sub.lastAtMs)),
          measure: measure === "cost" ? cost(sub) : tokenCount(sub, measured(sub, measure)),
          tokens: tokenCount(sub, tokensWithoutCache(sub)),
          cost: cost(sub),
          receipt: renderReceiptButton(subagentAsSession(sub), `${tableKey}:sub`),
        },
      });
    }

    if (row.missingSubagentCount && row.missingSubagentCount > 0) {
      out.push({
        className: "console-usage-subrow is-missing",
        cells: {
          session: h(
            document,
            "span",
            { className: "console-usage-subrow-indent", style: "--tree-depth: 1" },
            h(
              document,
              "span",
              { className: "console-usage-subrow-missing" },
              fill(messages.missingSubagents, { count: count(row.missingSubagentCount) }),
            ),
          ),
          harness: "",
          model: "",
          last: "",
          measure: "—",
          tokens: "—",
          cost: "—",
          receipt: "",
        },
      });
    }

    return out;
  };

  const headerLead: Node = hasRecent
    ? h(
        document,
        "div",
        {
          className: "console-usage-tabs",
          role: "tablist",
          "aria-label": messages.sessionsTabs,
        },
        ...(
          [
            { key: "sessions", label: messages.topSessions, count: data.sessions.length },
            {
              key: "recent",
              label: messages.recentSessions,
              count: data.recentSessions?.length ?? 0,
            },
          ] as const
        ).map((tab) => {
          const button = h(
            document,
            "button",
            {
              type: "button",
              role: "tab",
              className: "console-usage-tab",
              "aria-selected": activeTab === tab.key ? "true" : "false",
              "data-sessions-tab": tab.key,
            },
            h(document, "span", {}, tab.label),
            h(document, "span", { className: "console-usage-tab__count" }, count(tab.count)),
          );
          button.addEventListener("click", () => {
            if (input.sessionsTab === tab.key) return;
            input.onSelectTab(tab.key);
          });
          return focusKey(button, `sessions:tab:${tab.key}`);
        }),
      )
    : h(document, "h2", { className: "console-usage-card__title" }, messages.topSessions);

  if (hasRecent && headerLead instanceof HTMLElement) {
    attachSlidingIndicator(document, headerLead, {
      key: "sessions-tabs",
      activeSelector: '.console-usage-tab[aria-selected="true"]',
      thumbClass: "console-usage-tabs__indicator",
      mode: "underline",
      signal,
    });
  }

  const subagentToggle = focusKey(
    h(
      document,
      "button",
      {
        type: "button",
        className: "console-usage-chip",
        "aria-pressed": includeSubagents ? "true" : "false",
        "data-include-subagents": "true",
      },
      messages.includeSubagents,
    ),
    "sessions:include-subagents",
  );
  subagentToggle.addEventListener("click", () => {
    input.onToggleIncludeSubagents();
  });

  return h(
    document,
    "section",
    { className: "console-usage-card", "data-usage-zone": "sessions" },
    h(document, "div", { className: "console-usage-card__header" }, headerLead, subagentToggle),
    rows.length === 0
      ? h(
          document,
          "div",
          { className: "console-usage-table-empty" },
          h(document, "p", { className: "console-muted" }, messages.empty),
        )
      : dataTable(document, {
          key: tableKey,
          columns,
          rows,
          state: input.tableStates[tableKey],
          limit: input.sessionLimit,
          sortLabel: (label) => fill(messages.sortBy, { name: label }),
          moreLabel: (hidden) => fill(messages.showMore, { count: hidden }),
          lessLabel: messages.showLess,
          subRows: subRowsFor,
          onState: (state) => {
            input.onTableState(tableKey, state);
          },
        }),
  );
}
