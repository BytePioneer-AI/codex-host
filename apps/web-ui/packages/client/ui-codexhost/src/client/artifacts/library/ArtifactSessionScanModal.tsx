/** Modal for scanning historical session directories and batch-binding deliverables. */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { BottomSheet, Button } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactImportBatchItem, ArtifactScannedSession } from "@codexhost/shared-contracts";
import {
  importArtifactWorkspaceBatch,
  scanHistoricalArtifactSessions,
} from "../artifacts-api-extra.ts";
import type { ArtifactsTranslate } from "../locales.ts";

export interface ArtifactSessionScanModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onImported: () => void;
  readonly onNotify: (text: string, tone?: "success") => void;
  readonly t: ArtifactsTranslate;
}

type RangeOption = 7 | 14 | 30 | "all";

function itemKey(projectPath: string, relPath: string): string {
  return `${projectPath}::${relPath}`;
}

export function ArtifactSessionScanModal({
  open,
  onClose,
  onImported,
  onNotify,
  t,
}: ArtifactSessionScanModalProps): ReactNode {
  const [range, setRange] = useState<RangeOption>(14);
  const [sessions, setSessions] = useState<readonly ArtifactScannedSession[]>([]);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runScan = useCallback(
    async (selectedRange: RangeOption) => {
      setLoading(true);
      setError(null);
      try {
        const res = await scanHistoricalArtifactSessions(
          selectedRange === "all" ? null : selectedRange,
        );
        setSessions(res.sessions);
        const defaults = new Set<string>();
        for (const session of res.sessions) {
          for (const candidate of session.candidates) {
            if (!candidate.alreadyBound && candidate.kind !== "image") {
              defaults.add(itemKey(session.projectPath, candidate.relPath));
            }
          }
        }
        setSelected(defaults);
      } catch (err) {
        setError(err instanceof Error ? err.message : t("scan.loadFailed"));
      } finally {
        setLoading(false);
      }
    },
    [t],
  );

  useEffect(() => {
    if (open) {
      void runScan(range);
    }
  }, [open, range, runScan]);

  const toggleItem = useCallback((key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const selectedItems = useMemo<ArtifactImportBatchItem[]>(() => {
    const items: ArtifactImportBatchItem[] = [];
    for (const session of sessions) {
      for (const candidate of session.candidates) {
        if (candidate.alreadyBound) continue;
        const key = itemKey(session.projectPath, candidate.relPath);
        if (!selected.has(key)) continue;
        items.push({
          projectPath: session.projectPath,
          relPath: candidate.relPath,
          title: candidate.title,
          kind: candidate.kind,
          originThreadId: session.threadId,
          bindWorkspace: candidate.bindable,
        });
      }
    }
    return items;
  }, [selected, sessions]);

  const handleImport = useCallback(async () => {
    if (selectedItems.length === 0) return;
    setImporting(true);
    setError(null);
    try {
      const res = await importArtifactWorkspaceBatch(selectedItems);
      onImported();
      onNotify(t("scan.imported", { count: res.imported.length }), "success");
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("scan.importFailed"));
    } finally {
      setImporting(false);
    }
  }, [onClose, onImported, onNotify, selectedItems, t]);

  return (
    <BottomSheet open={open} title={t("scan.title")} onClose={onClose} dataSheet="session-scan">
      <div style={{ display: "flex", flexDirection: "column", gap: 12, padding: "4px 0 8px" }}>
        <p style={{ margin: 0, fontSize: 13, opacity: 0.8 }}>{t("scan.description")}</p>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {(
            [
              [7, t("scan.range7d")],
              [14, t("scan.range14d")],
              [30, t("scan.range30d")],
              ["all", t("scan.rangeAll")],
            ] as const
          ).map(([val, label]) => (
            <Button
              key={String(val)}
              size="sm"
              variant={range === val ? "primary" : "ghost"}
              disabled={loading || importing}
              onClick={() => setRange(val)}
            >
              {label}
            </Button>
          ))}
        </div>

        {loading && <div style={{ fontSize: 13 }}>{t("scan.scanning")}</div>}
        {error !== null && (
          <div style={{ fontSize: 13, color: "var(--ch-danger, #d93025)" }}>{error}</div>
        )}
        {!loading && sessions.length === 0 && (
          <div style={{ fontSize: 13, opacity: 0.7 }}>{t("scan.empty")}</div>
        )}

        {!loading && sessions.length > 0 && (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 10,
              maxHeight: 340,
              overflowY: "auto",
            }}
          >
            {sessions.map((session) => (
              <div
                key={session.projectPath}
                style={{
                  padding: "8px 10px",
                  borderRadius: 8,
                  border: "1px solid var(--ch-border, rgba(128,128,128,0.2))",
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                }}
              >
                <div style={{ fontSize: 12, fontWeight: 600 }}>{session.title}</div>
                <div style={{ fontSize: 11, opacity: 0.65 }}>{session.projectPath}</div>
                {session.candidates.map((c) => {
                  const key = itemKey(session.projectPath, c.relPath);
                  return (
                    <label
                      key={key}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        fontSize: 12,
                        opacity: c.alreadyBound ? 0.55 : 1,
                        cursor: c.alreadyBound ? "default" : "pointer",
                      }}
                    >
                      <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                        <input
                          type="checkbox"
                          disabled={c.alreadyBound || importing}
                          checked={c.alreadyBound || selected.has(key)}
                          onChange={() => toggleItem(key)}
                        />
                        <span
                          style={{
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {c.relPath}
                        </span>
                      </span>
                      <span style={{ fontSize: 11, opacity: 0.75, flexShrink: 0 }}>
                        {c.alreadyBound
                          ? t("scan.alreadyBound")
                          : c.bindable
                            ? t("scan.bindable")
                            : t("scan.selfHosted")}
                      </span>
                    </label>
                  );
                })}
              </div>
            ))}
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
          <Button size="sm" variant="ghost" onClick={onClose} disabled={importing}>
            {t("action.cancel")}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={loading || importing || selectedItems.length === 0}
            onClick={() => void handleImport()}
          >
            {importing
              ? t("scan.importing")
              : t("scan.importSelected", { count: selectedItems.length })}
          </Button>
        </div>
      </div>
    </BottomSheet>
  );
}
