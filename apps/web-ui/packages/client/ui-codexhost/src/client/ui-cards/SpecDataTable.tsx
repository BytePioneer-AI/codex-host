/**
 * Filterable, sortable declarative data table for V1b Spec UI Cards.
 * Evaluates `{{expr}}` cell interpolation against live card state, supports optional
 * row selection bound to `selectableStateKey`, and collapses into compact key-value
 * stacked rows on narrow mobile viewports (`<= 520px`) with zero horizontal overflow.
 */
import { useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import clsx from "clsx";
import { ArrowDown01Icon, ArrowUp01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import {
  interpolateSpecText,
  type UiCardSpecPrimitive,
  type UiCardSpecState,
  type UiCardSpecTableColumn,
  type UiCardSpecTableNode,
  type UiCardSpecTableRow,
} from "@codexhost/shared-contracts";
import { SearchField, Tag, UiIcon, type TagTone } from "@deepseek-ai/dsh-client-ui-primitives";
import css from "./SpecDataTable.module.css";

export interface SpecTableLabels {
  readonly searchPlaceholder: string;
  readonly clearSearch: string;
  readonly empty: string;
  readonly noMatches: string;
  readonly matchCount: (shown: number, total: number) => string;
  readonly selectedLabel: string;
  readonly sortAsc: string;
  readonly sortDesc: string;
  readonly sortNone: string;
}

export interface SpecDataTableProps {
  readonly node: UiCardSpecTableNode;
  readonly state: UiCardSpecState;
  readonly readOnly: boolean;
  readonly onSelectRow?: ((stateKey: string, value: UiCardSpecPrimitive) => void) | undefined;
  readonly labels: SpecTableLabels;
}

type SortDirection = "asc" | "desc";

interface SortState {
  readonly columnKey: string;
  readonly direction: SortDirection;
}

interface ResolvedCell {
  readonly display: string;
  readonly sortNumber: number | null;
  readonly sortText: string;
  readonly isEmpty: boolean;
}

interface ResolvedRow {
  readonly index: number;
  readonly selectionValue: UiCardSpecPrimitive;
  readonly cells: Readonly<Record<string, ResolvedCell>>;
  readonly searchHaystack: string;
}

const NUMERIC_SORT_RE = /^[\s$€£¥₩%+,._-]*([-+]?\d+(?:,\d{3})*(?:\.\d+)?)[\s%a-zA-Z/]*$/u;

function parseSortableNumber(raw: UiCardSpecPrimitive, display: string): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const trimmed = display.trim();
  if (trimmed.length === 0 || trimmed === "—") return null;
  const direct = Number(trimmed.replace(/,/gu, ""));
  if (Number.isFinite(direct)) return direct;
  const match = NUMERIC_SORT_RE.exec(trimmed);
  if (!match?.[1]) return null;
  const parsed = Number(match[1].replace(/,/gu, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveCellValue(
  raw: UiCardSpecPrimitive | undefined,
  column: UiCardSpecTableColumn,
  state: UiCardSpecState,
): ResolvedCell {
  if (raw === undefined || raw === null) {
    return { display: "—", sortNumber: null, sortText: "", isEmpty: true };
  }
  if (typeof raw === "string") {
    const interpolated = interpolateSpecText(raw, state);
    const trimmed = interpolated.trim();
    const sortNumber = column.format === "number" ? parseSortableNumber(raw, interpolated) : null;
    return {
      display: trimmed.length > 0 ? interpolated : "—",
      sortNumber,
      sortText: trimmed.toLowerCase(),
      isEmpty: trimmed.length === 0,
    };
  }
  if (typeof raw === "number") {
    return {
      display: String(raw),
      sortNumber: Number.isFinite(raw) ? raw : null,
      sortText: String(raw),
      isEmpty: false,
    };
  }
  return {
    display: raw ? "true" : "false",
    sortNumber: raw ? 1 : 0,
    sortText: raw ? "true" : "false",
    isEmpty: false,
  };
}

function resolveRowSelectionValue(
  row: UiCardSpecTableRow,
  columns: readonly UiCardSpecTableColumn[],
  selectableStateKey: string | undefined,
  rowIndex: number,
  state: UiCardSpecState,
): UiCardSpecPrimitive {
  const candidates: (UiCardSpecPrimitive | undefined)[] = [];
  if (Object.prototype.hasOwnProperty.call(row, "id")) {
    candidates.push(row.id);
  }
  if (
    selectableStateKey !== undefined &&
    Object.prototype.hasOwnProperty.call(row, selectableStateKey)
  ) {
    candidates.push(row[selectableStateKey]);
  }
  const firstColKey = columns[0]?.key;
  if (firstColKey !== undefined && Object.prototype.hasOwnProperty.call(row, firstColKey)) {
    candidates.push(row[firstColKey]);
  }
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    if (typeof candidate === "string") {
      const interpolated = interpolateSpecText(candidate, state).trim();
      if (interpolated.length > 0) return interpolated;
      continue;
    }
    return candidate;
  }
  return String(rowIndex);
}

function isRowSelected(
  currentStateValue: UiCardSpecState[string] | undefined,
  rowSelectionValue: UiCardSpecPrimitive,
): boolean {
  if (currentStateValue === undefined || currentStateValue === null) return false;
  if (Array.isArray(currentStateValue)) return false;
  if (currentStateValue === rowSelectionValue) return true;
  if (typeof rowSelectionValue === "string" || typeof rowSelectionValue === "number") {
    return String(currentStateValue) === String(rowSelectionValue);
  }
  return false;
}

function resolveBadgeTone(display: string): TagTone {
  const normalized = display.trim().toLowerCase();
  if (
    /^(ok|pass|passed|ready|active|healthy|done|success|recommended|推荐|正常|通过|完成)$/u.test(
      normalized,
    )
  ) {
    return "success";
  }
  if (/^(warn|warning|pending|beta|degraded|caution|警告|待定|注意)$/u.test(normalized)) {
    return "warning";
  }
  if (/^(err|error|fail|failed|critical|blocked|offline|错误|失败|异常|阻塞)$/u.test(normalized)) {
    return "danger";
  }
  if (/^(info|new|pro|default|primary|默认|新增)$/u.test(normalized)) {
    return "info";
  }
  return "neutral";
}

function resolveColumnAlign(column: UiCardSpecTableColumn): "left" | "center" | "right" {
  if (column.align !== undefined) return column.align;
  return column.format === "number" ? "right" : "left";
}

export function SpecDataTable({
  node,
  state,
  readOnly,
  onSelectRow,
  labels,
}: SpecDataTableProps): ReactNode {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortState | null>(null);

  const selectableStateKey = node.selectableStateKey;
  const isSelectable = selectableStateKey !== undefined;
  const canSelect = isSelectable && !readOnly && onSelectRow !== undefined;
  const currentSelected =
    selectableStateKey !== undefined &&
    Object.prototype.hasOwnProperty.call(state, selectableStateKey)
      ? state[selectableStateKey]
      : undefined;

  const resolvedRows = useMemo<readonly ResolvedRow[]>(() => {
    return node.rows.map((row, index) => {
      const cells: Record<string, ResolvedCell> = {};
      const parts: string[] = [];
      for (const column of node.columns) {
        const raw = Object.prototype.hasOwnProperty.call(row, column.key)
          ? row[column.key]
          : undefined;
        const cell = resolveCellValue(raw, column, state);
        cells[column.key] = cell;
        if (!cell.isEmpty) parts.push(cell.sortText);
      }
      const selectionValue = resolveRowSelectionValue(
        row,
        node.columns,
        selectableStateKey,
        index,
        state,
      );
      return {
        index,
        selectionValue,
        cells,
        searchHaystack: parts.join(" "),
      };
    });
  }, [node.columns, node.rows, selectableStateKey, state]);

  const filteredAndSortedRows = useMemo<readonly ResolvedRow[]>(() => {
    const trimmed = node.searchable ? query.trim().toLowerCase() : "";
    const filtered =
      trimmed.length > 0
        ? resolvedRows.filter((row) => row.searchHaystack.includes(trimmed))
        : resolvedRows;

    if (sort === null) return filtered;

    const factor = sort.direction === "asc" ? 1 : -1;
    const column = node.columns.find((col) => col.key === sort.columnKey);
    if (!column) return filtered;

    return [...filtered].sort((left, right) => {
      const leftCell = left.cells[sort.columnKey];
      const rightCell = right.cells[sort.columnKey];
      const leftEmpty = leftCell?.isEmpty ?? true;
      const rightEmpty = rightCell?.isEmpty ?? true;
      if (leftEmpty && rightEmpty) return left.index - right.index;
      if (leftEmpty) return 1;
      if (rightEmpty) return -1;

      const leftNum =
        leftCell?.sortNumber ??
        (column.format === "number" ? null : parseSortableNumber(null, leftCell?.display ?? ""));
      const rightNum =
        rightCell?.sortNumber ??
        (column.format === "number" ? null : parseSortableNumber(null, rightCell?.display ?? ""));
      if (leftNum !== null && rightNum !== null && leftNum !== rightNum) {
        return (leftNum - rightNum) * factor;
      }

      const cmp = (leftCell?.sortText ?? "").localeCompare(rightCell?.sortText ?? "", undefined, {
        numeric: true,
        sensitivity: "base",
      });
      if (cmp !== 0) return cmp * factor;
      return left.index - right.index;
    });
  }, [node.columns, node.searchable, query, resolvedRows, sort]);

  const handleToggleSort = (columnKey: string): void => {
    setSort((current) => {
      if (current === null || current.columnKey !== columnKey) {
        return { columnKey, direction: "asc" };
      }
      if (current.direction === "asc") {
        return { columnKey, direction: "desc" };
      }
      return null;
    });
  };

  const handleActivateRow = (row: ResolvedRow): void => {
    if (!canSelect || selectableStateKey === undefined) return;
    onSelectRow(selectableStateKey, row.selectionValue);
  };

  const handleRowKeyDown = (event: KeyboardEvent<HTMLTableRowElement>, row: ResolvedRow): void => {
    if (!canSelect) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      handleActivateRow(row);
    }
  };

  const hasSearchQuery = node.searchable === true && query.trim().length > 0;
  const emptyMessage = hasSearchQuery
    ? labels.noMatches
    : node.emptyText?.trim()
      ? interpolateSpecText(node.emptyText, state)
      : labels.empty;

  return (
    <div className={css.root} data-spec-table="">
      {node.searchable && (
        <div className={css.toolbar}>
          <SearchField
            className={css.searchField}
            placeholder={labels.searchPlaceholder}
            aria-label={labels.searchPlaceholder}
            value={query}
            onChange={setQuery}
            clearLabel={labels.clearSearch}
            onClear={() => setQuery("")}
          />
          {hasSearchQuery && (
            <span className={css.matchCount}>
              {labels.matchCount(filteredAndSortedRows.length, resolvedRows.length)}
            </span>
          )}
        </div>
      )}

      <div className={css.surface}>
        <table className={css.table} data-selectable={isSelectable ? "true" : undefined}>
          <thead className={css.thead}>
            <tr className={css.headRow}>
              {node.columns.map((column) => {
                const align = resolveColumnAlign(column);
                const isSorted = sort?.columnKey === column.key;
                const direction = isSorted ? sort.direction : null;
                const ariaSort = column.sortable
                  ? direction === "asc"
                    ? "ascending"
                    : direction === "desc"
                      ? "descending"
                      : "none"
                  : undefined;

                return (
                  <th
                    key={column.key}
                    scope="col"
                    className={clsx(css.th, column.format === "number" && css.numeric)}
                    data-align={align}
                    aria-sort={ariaSort}
                  >
                    {column.sortable ? (
                      <button
                        type="button"
                        className={css.sortButton}
                        data-align={align}
                        data-sorted={direction ?? undefined}
                        title={
                          direction === "asc"
                            ? labels.sortDesc
                            : direction === "desc"
                              ? labels.sortNone
                              : labels.sortAsc
                        }
                        onClick={() => handleToggleSort(column.key)}
                      >
                        <span className={css.headerLabel}>{column.label}</span>
                        <span className={css.sortIcons} aria-hidden="true">
                          <UiIcon
                            icon={ArrowUp01Icon}
                            size={11}
                            className={clsx(
                              css.sortIcon,
                              direction === "asc" && css.sortIconActive,
                            )}
                          />
                          <UiIcon
                            icon={ArrowDown01Icon}
                            size={11}
                            className={clsx(
                              css.sortIcon,
                              direction === "desc" && css.sortIconActive,
                            )}
                          />
                        </span>
                      </button>
                    ) : (
                      <span className={css.headerLabel}>{column.label}</span>
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>

          <tbody className={css.tbody}>
            {filteredAndSortedRows.length === 0 ? (
              <tr className={css.emptyRow}>
                <td className={css.emptyCell} colSpan={node.columns.length}>
                  {emptyMessage}
                </td>
              </tr>
            ) : (
              filteredAndSortedRows.map((row) => {
                const selected = isSelectable && isRowSelected(currentSelected, row.selectionValue);
                return (
                  <tr
                    key={`${row.index}-${String(row.selectionValue)}`}
                    className={clsx(
                      css.row,
                      canSelect && css.rowInteractive,
                      selected && css.rowSelected,
                    )}
                    data-selected={selected ? "true" : undefined}
                    data-readonly={readOnly ? "true" : undefined}
                    tabIndex={canSelect ? 0 : undefined}
                    aria-selected={isSelectable ? selected : undefined}
                    onClick={canSelect ? () => handleActivateRow(row) : undefined}
                    onKeyDown={canSelect ? (event) => handleRowKeyDown(event, row) : undefined}
                  >
                    {node.columns.map((column, colIndex) => {
                      const align = resolveColumnAlign(column);
                      const cell = row.cells[column.key];
                      const display = cell?.display ?? "—";
                      const showSelectedMark = isSelectable && colIndex === 0;

                      return (
                        <td
                          key={column.key}
                          className={clsx(
                            css.td,
                            column.format === "number" && css.numeric,
                            cell?.isEmpty && css.mutedCell,
                          )}
                          data-align={align}
                          data-label={column.label}
                          data-first-col={colIndex === 0 ? "true" : undefined}
                        >
                          <span className={css.cellContent} data-align={align}>
                            {showSelectedMark && (
                              <span
                                className={clsx(
                                  css.selectionMark,
                                  selected && css.selectionMarkActive,
                                )}
                                aria-label={selected ? labels.selectedLabel : undefined}
                                aria-hidden={!selected}
                              >
                                {selected && (
                                  <UiIcon icon={Tick02Icon} size={11} strokeWidth={2.2} />
                                )}
                              </span>
                            )}
                            {column.format === "badge" && !cell?.isEmpty ? (
                              <Tag tone={resolveBadgeTone(display)} className={css.cellBadge}>
                                {display}
                              </Tag>
                            ) : (
                              <span className={css.cellText}>{display}</span>
                            )}
                          </span>
                        </td>
                      );
                    })}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
