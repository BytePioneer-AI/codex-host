/**
 * Integration slots for `GitDiffView` and `GitCommitGraph`.
 *
 * Keeps the workbench shell decoupled from the diff/graph renderer bundle so
 * `GitDiffViewSlot` and `GitCommitGraphSlot` can be swapped to the rich
 * Shiki/SVG implementations without touching any caller.
 */
import { useState, type FormEvent, type ReactNode } from "react";
import type { GitCommitGraphProps, GitDiffViewProps } from "./git-workbench-types.ts";

function formatShortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function GitDiffViewSlot({
  diff,
  loading,
  error,
  mode,
  onModeChange,
  onForceLoad,
  onSendCommentToChat,
  onBack,
  labels,
}: GitDiffViewProps): ReactNode {
  const [commentOpen, setCommentOpen] = useState(false);
  const [commentNote, setCommentNote] = useState("");

  const handleSubmitComment = (event: FormEvent): void => {
    event.preventDefault();
    if (!diff || !onSendCommentToChat) return;
    const trimmed = commentNote.trim();
    if (!trimmed) return;
    const previewLines = diff.patch
      .split("\n")
      .filter((line) => !line.startsWith("diff --git") && !line.startsWith("index "))
      .slice(0, 12)
      .join("\n");
    onSendCommentToChat({
      path: diff.path,
      lineStart: 1,
      lineEnd: Math.max(1, Math.min(diff.totalLines || 1, 12)),
      side: "new",
      codeSnippet: previewLines,
      note: trimmed,
    });
    setCommentNote("");
    setCommentOpen(false);
  };

  if (loading && !diff) {
    return (
      <div style={{ padding: 24, color: "var(--dsw-alias-label-secondary)", fontSize: 13 }}>
        {labels?.loading ?? "Loading diff…"}
      </div>
    );
  }

  if (error) {
    return (
      <div style={{ padding: 24, color: "var(--dsw-alias-state-error-primary)", fontSize: 13 }}>
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            style={{
              marginBottom: 12,
              padding: "4px 10px",
              borderRadius: "var(--dsw-radius-sm)",
              border: "0.5px solid var(--dsw-alias-border-l2)",
              background: "transparent",
              color: "var(--dsw-alias-label-primary)",
              cursor: "pointer",
            }}
          >
            ← {labels?.back ?? "Back"}
          </button>
        )}
        <div>{error}</div>
      </div>
    );
  }

  if (!diff) {
    return (
      <div
        style={{
          display: "flex",
          flex: "1 1 auto",
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          color: "var(--dsw-alias-label-tertiary)",
          fontSize: 13,
        }}
      >
        {labels?.empty ?? "Select a file to inspect its diff"}
      </div>
    );
  }

  const scopeLabel =
    diff.scope === "staged"
      ? (labels?.stagedBadge ?? "Staged")
      : diff.scope === "commit"
        ? `${labels?.commitBadge ?? "Commit"} ${diff.commitSha?.slice(0, 7) ?? ""}`
        : (labels?.unstagedBadge ?? "Working tree");

  const patchLines = diff.patch ? diff.patch.split("\n") : [];

  return (
    <div style={{ display: "flex", flex: "1 1 auto", flexDirection: "column", minHeight: 0 }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          height: 38,
          padding: "0 12px",
          borderBottom: "0.5px solid var(--dsw-alias-border-l3)",
          flex: "0 0 auto",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              style={{
                padding: "3px 8px",
                fontSize: 12,
                borderRadius: "var(--dsw-radius-sm)",
                border: "0.5px solid var(--dsw-alias-border-l2)",
                background: "transparent",
                color: "var(--dsw-alias-label-primary)",
                cursor: "pointer",
                flex: "0 0 auto",
              }}
            >
              ← {labels?.back ?? "Back"}
            </button>
          )}
          <span
            style={{
              fontWeight: 600,
              fontSize: 12.5,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            title={diff.path}
          >
            {diff.path}
          </span>
          <span
            style={{
              fontSize: 11,
              padding: "1px 6px",
              borderRadius: 999,
              background: "var(--dsw-alias-bg-layer-2)",
              color: "var(--dsw-alias-label-secondary)",
              flex: "0 0 auto",
            }}
          >
            {scopeLabel}
          </span>
          <span style={{ fontSize: 11.5, fontVariantNumeric: "tabular-nums", flex: "0 0 auto" }}>
            <span style={{ color: "var(--dsw-alias-state-success-primary, #16a34a)" }}>
              +{diff.additions}
            </span>{" "}
            <span style={{ color: "var(--dsw-alias-state-error-primary, #dc2626)" }}>
              -{diff.deletions}
            </span>
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flex: "0 0 auto" }}>
          {onSendCommentToChat && !diff.binary && !diff.tooLarge && (
            <button
              type="button"
              onClick={() => setCommentOpen((prev) => !prev)}
              style={{
                padding: "3px 8px",
                fontSize: 11.5,
                borderRadius: "var(--dsw-radius-sm)",
                border: "0.5px solid var(--dsw-alias-border-l2)",
                background: "transparent",
                color: "var(--dsw-alias-label-primary)",
                cursor: "pointer",
              }}
            >
              {labels?.addComment ?? "Comment in chat"}
            </button>
          )}
          <div
            style={{
              display: "inline-flex",
              border: "0.5px solid var(--dsw-alias-border-l2)",
              borderRadius: "var(--dsw-radius-sm)",
              overflow: "hidden",
            }}
          >
            {(["unified", "split"] as const).map((nextMode) => (
              <button
                key={nextMode}
                type="button"
                onClick={() => onModeChange(nextMode)}
                style={{
                  padding: "3px 8px",
                  fontSize: 11.5,
                  border: "none",
                  cursor: "pointer",
                  background:
                    mode === nextMode ? "var(--dsw-alias-interactive-bg-active)" : "transparent",
                  color:
                    mode === nextMode
                      ? "var(--dsw-alias-label-primary)"
                      : "var(--dsw-alias-label-secondary)",
                }}
              >
                {nextMode === "unified"
                  ? (labels?.unified ?? "Unified")
                  : (labels?.split ?? "Split")}
              </button>
            ))}
          </div>
        </div>
      </div>

      {commentOpen && onSendCommentToChat && (
        <form
          onSubmit={handleSubmitComment}
          style={{
            display: "flex",
            gap: 6,
            padding: "8px 12px",
            borderBottom: "0.5px solid var(--dsw-alias-border-l3)",
            background: "var(--dsw-alias-bg-layer-1)",
          }}
        >
          <input
            type="text"
            value={commentNote}
            onChange={(event) => setCommentNote(event.target.value)}
            placeholder={labels?.commentPlaceholder ?? "Describe what to fix…"}
            style={{
              flex: "1 1 auto",
              height: 28,
              padding: "0 8px",
              fontSize: 12,
              color: "var(--dsw-alias-label-primary)",
              background: "var(--dsw-specific-input-major, var(--dsw-alias-bg-base))",
              border: "0.5px solid var(--dsw-alias-border-l2)",
              borderRadius: "var(--dsw-radius-sm)",
            }}
          />
          <button
            type="submit"
            disabled={commentNote.trim().length === 0}
            style={{
              height: 28,
              padding: "0 10px",
              fontSize: 12,
              border: "none",
              borderRadius: "var(--dsw-radius-sm)",
              background: "var(--dsw-alias-button-primary-fill)",
              color: "var(--dsw-alias-label-primary-foreground)",
              cursor: "pointer",
            }}
          >
            {labels?.sendToChat ?? "Add to chat"}
          </button>
        </form>
      )}

      {diff.binary ? (
        <div style={{ padding: 24, color: "var(--dsw-alias-label-secondary)", fontSize: 13 }}>
          {labels?.binaryFile ?? "Binary file cannot be previewed."}
        </div>
      ) : diff.tooLarge ? (
        <div style={{ padding: 24, display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontWeight: 600, fontSize: 13 }}>
            {(labels?.tooLargeTitle ?? "Large diff ({lines} lines)").replace(
              "{lines}",
              String(diff.totalLines),
            )}
          </div>
          <div style={{ color: "var(--dsw-alias-label-secondary)", fontSize: 12.5 }}>
            {diff.truncatedReason || labels?.tooLargeDescription}
          </div>
          {onForceLoad && (
            <div>
              <button
                type="button"
                onClick={onForceLoad}
                style={{
                  height: 28,
                  padding: "0 12px",
                  fontSize: 12,
                  borderRadius: "var(--dsw-radius-sm)",
                  border: "0.5px solid var(--dsw-alias-border-l2)",
                  background: "transparent",
                  color: "var(--dsw-alias-label-primary)",
                  cursor: "pointer",
                }}
              >
                {labels?.forceLoad ?? "Load anyway"}
              </button>
            </div>
          )}
        </div>
      ) : (
        <div
          style={{
            flex: "1 1 auto",
            minHeight: 0,
            overflow: "auto",
            padding: "8px 0",
            fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
            fontSize: 12,
            lineHeight: 1.55,
          }}
        >
          {patchLines.map((line, index) => {
            const isAdd = line.startsWith("+") && !line.startsWith("+++");
            const isDel = line.startsWith("-") && !line.startsWith("---");
            const isHunk = line.startsWith("@@");
            return (
              <div
                key={index}
                style={{
                  padding: "0 12px",
                  whiteSpace: "pre",
                  background: isAdd
                    ? "color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 12%, transparent)"
                    : isDel
                      ? "color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 12%, transparent)"
                      : isHunk
                        ? "var(--dsw-alias-bg-layer-1)"
                        : "transparent",
                  color: isHunk
                    ? "var(--dsw-alias-label-tertiary)"
                    : "var(--dsw-alias-label-primary)",
                }}
              >
                {line || " "}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function GitCommitGraphSlot({
  commits,
  loading,
  hasMore,
  loadingMore,
  error,
  expandedCommitSha,
  commitFilesBySha,
  loadingCommitSha,
  selectedCommitFile,
  onToggleCommit,
  onSelectCommitFile,
  onLoadMore,
  labels,
}: GitCommitGraphProps): ReactNode {
  if (loading && commits.length === 0) {
    return (
      <div style={{ padding: 20, color: "var(--dsw-alias-label-secondary)", fontSize: 12.5 }}>
        {labels?.loading ?? "Loading commits…"}
      </div>
    );
  }

  if (error && commits.length === 0) {
    return (
      <div style={{ padding: 20, color: "var(--dsw-alias-state-error-primary)", fontSize: 12.5 }}>
        {error}
      </div>
    );
  }

  if (commits.length === 0) {
    return (
      <div style={{ padding: 20, color: "var(--dsw-alias-label-tertiary)", fontSize: 12.5 }}>
        {labels?.empty ?? "No commits yet"}
      </div>
    );
  }

  return (
    <div
      style={{
        display: "flex",
        flex: "1 1 auto",
        flexDirection: "column",
        minHeight: 0,
        overflow: "auto",
      }}
    >
      {commits.map((commit) => {
        const expanded = expandedCommitSha === commit.sha;
        const details = commitFilesBySha[commit.sha];
        const isLoadingFiles = loadingCommitSha === commit.sha;
        return (
          <div key={commit.sha} style={{ borderBottom: "0.5px solid var(--dsw-alias-border-l3)" }}>
            <button
              type="button"
              onClick={() => onToggleCommit(commit.sha)}
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 3,
                width: "100%",
                padding: "8px 10px",
                textAlign: "left",
                background: expanded ? "var(--dsw-alias-interactive-bg-active)" : "transparent",
                border: "none",
                color: "var(--dsw-alias-label-primary)",
                cursor: "pointer",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <span
                  style={{
                    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                    fontSize: 11,
                    color: "var(--dsw-alias-brand-primary)",
                  }}
                >
                  {commit.shortSha}
                </span>
                {commit.refs.map((ref) => (
                  <span
                    key={`${ref.kind}:${ref.name}`}
                    style={{
                      fontSize: 10.5,
                      padding: "0 5px",
                      borderRadius: 4,
                      background: "var(--dsw-alias-bg-layer-2)",
                      color: "var(--dsw-alias-label-secondary)",
                    }}
                  >
                    {ref.name}
                  </span>
                ))}
              </div>
              <div
                style={{
                  fontSize: 12.5,
                  fontWeight: 500,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {commit.subject}
              </div>
              <div style={{ fontSize: 11, color: "var(--dsw-alias-label-tertiary)" }}>
                {commit.authorName} · {formatShortDate(commit.authoredAt)}
              </div>
            </button>

            {expanded && (
              <div
                style={{ padding: "4px 10px 8px 18px", background: "var(--dsw-alias-bg-layer-1)" }}
              >
                {isLoadingFiles && !details ? (
                  <div style={{ fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)" }}>
                    {labels?.loadingFiles ?? "Loading files…"}
                  </div>
                ) : !details || details.files.length === 0 ? (
                  <div style={{ fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)" }}>
                    {labels?.noFiles ?? "No changed files"}
                  </div>
                ) : (
                  details.files.map((file) => {
                    const isSelected =
                      selectedCommitFile?.sha === commit.sha &&
                      selectedCommitFile.path === file.path;
                    return (
                      <button
                        key={file.path}
                        type="button"
                        onClick={() => onSelectCommitFile(commit.sha, file)}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 6,
                          width: "100%",
                          padding: "4px 6px",
                          fontSize: 12,
                          textAlign: "left",
                          border: "none",
                          borderRadius: "var(--dsw-radius-xs)",
                          background: isSelected
                            ? "var(--dsw-alias-interactive-bg-active)"
                            : "transparent",
                          color: "var(--dsw-alias-label-primary)",
                          cursor: "pointer",
                        }}
                      >
                        <span
                          style={{
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {file.path}
                        </span>
                        <span style={{ fontSize: 11, color: "var(--dsw-alias-label-tertiary)" }}>
                          {file.status}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            )}
          </div>
        );
      })}

      {hasMore && (
        <div style={{ padding: 10, textAlign: "center" }}>
          <button
            type="button"
            disabled={loadingMore}
            onClick={onLoadMore}
            style={{
              height: 28,
              padding: "0 12px",
              fontSize: 12,
              borderRadius: "var(--dsw-radius-sm)",
              border: "0.5px solid var(--dsw-alias-border-l2)",
              background: "transparent",
              color: "var(--dsw-alias-label-primary)",
              cursor: "pointer",
            }}
          >
            {loadingMore
              ? (labels?.loadingMore ?? "Loading more…")
              : (labels?.loadMore ?? "Load more")}
          </button>
        </div>
      )}
    </div>
  );
}
