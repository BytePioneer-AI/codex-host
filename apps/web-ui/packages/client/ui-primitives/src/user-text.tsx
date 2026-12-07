/**
 * Display projection of reference forms in sent user text (bubble and queue
 * rows). The logged model text remains the single truth; this is presentation
 * only. Inline references follow the consumer's wrapping policy and keep long
 * labels within its width. Explicit CH `[@label](thread://...?hostId=...)` and
 * DSH `@[label](dsh-session:...)` forms fold to session labels; exact session labels
 * supplied by an adjacent recall decorate their bare `@label` mention; plain
 * `@name` word-boundary tokens decorate by shape alone; explicit Harness
 * delegation carriers fold to their name and plugin icon; explicit Harness
 * command carriers `[@/cmd](subagent://codexhost-command.*)` fold to `/cmd`
 * command chips; and a plain `/name`
 * token decorates only when the caller names it — a skill the host actually
 * loaded for that message (ui-chat reads the step's `skill-invocation`
 * injections) or the command a command-input bubble echoes — so `/123` or a
 * stray `/word` stays plain text. A `/name` token is whitespace-bounded like
 * the host skill gesture (`dsh-tool-skill`): it ends at whitespace or the
 * text end, so slash paths (`/nfs-hg/xxx`, `/plan.md`) and punctuation-glued
 * tokens (`/plan。`) stay plain even for a loaded name.
 */
import type { ReactNode } from "react";
import clsx from "clsx";
import {
  delegationMentionMatcher,
  parseDelegationMentionFooter,
  restoreDelegationMentionCarriers,
  type DelegationMention,
} from "@codexhost/shared-contracts/mentions";
import { ReferenceIconRegular } from "./ReferenceIcon.tsx";
import { parseFencedCodeBlocks, trimCodeAdjacentNewlines } from "./fenced-code.ts";
import { planUserTextRanges } from "./user-text-ranges.ts";
import { MarkdownAnchor } from "./markdown/MarkdownAnchor.tsx";
import css from "./user-text.module.css";
import markdownCss from "./markdown/MarkdownText.module.css";

/** Optional navigation supplied by consumers that can preview references. */
export interface UserTextReferences {
  /** Open a file path decoded from an `@` mention. */
  openFile: (path: string) => void;
  /** Open the source of a skill loaded for this message. */
  openSkill: (name: string) => void;
}

function projectInlineUserText(
  text: string,
  sessionLabels: readonly string[],
  slashNames: readonly string[],
  slashKind: "skill" | "command",
  references: UserTextReferences | undefined,
  webLinks: boolean,
  targets: readonly DelegationMention[] | undefined,
  keyPrefix = "",
): ReactNode {
  const ranges = planUserTextRanges(text, sessionLabels, slashNames, webLinks);
  const targetAt = targets?.length ? delegationMentionMatcher(text, targets) : undefined;
  const parts: ReactNode[] = [];
  let cursor = 0;
  const pushPlain = (from: number, to: number): void => {
    parts.push(
      <span key={`${keyPrefix}t${from}`} className={css.plainRun}>
        {text.slice(from, to)}
      </span>,
    );
  };
  for (const range of ranges) {
    if (range.start < cursor) continue;
    const { start: tokenStart, end, label, kind } = range;
    // An unresolved delegation label is literal text, not a file to open.
    if (kind === "plain" && targetAt?.(tokenStart)) continue;
    if (tokenStart > cursor) pushPlain(cursor, tokenStart);
    if (kind === "web" && range.href !== undefined) {
      parts.push(
        <span key={`${keyPrefix}${tokenStart}`} className={css.webLink}>
          <MarkdownAnchor href={range.href} glyph={false}>
            {[label]}
          </MarkdownAnchor>
        </span>,
      );
      cursor = end;
      continue;
    }
    const referenceKind =
      kind === "skill"
        ? "skill"
        : kind === "harness"
          ? "harness"
          : kind === "session"
            ? "session"
            : kind === "command"
              ? undefined
              : label.startsWith("@")
                ? label.replace(/^@"|"$/gu, "").endsWith("/")
                  ? "folder"
                  : "file"
                : undefined;
    const chipKind = kind === "command" ? "command" : (referenceKind ?? slashKind);
    const displayLabel =
      range.display ??
      (referenceKind === undefined
        ? label
        : referenceKind === "session"
          ? label.slice(1)
          : (label.slice(1).replace(/^"|"$/gu, "").split(/[\\/]/u).filter(Boolean).at(-1) ??
            label.slice(1)));
    const contents = (
      <>
        {referenceKind !== undefined && (
          <ReferenceIconRegular
            kind={referenceKind === "harness" ? "session" : referenceKind}
            reference={label}
            size={16}
            className={css.refIcon}
          />
        )}
        {displayLabel}
      </>
    );
    const open =
      references === undefined || kind === "command"
        ? undefined
        : referenceKind === "file"
          ? () => {
              references.openFile(label.slice(1).replace(/^"|"$/gu, ""));
            }
          : referenceKind === undefined && slashKind === "skill"
            ? () => {
                references.openSkill(label.slice(1));
              }
            : undefined;
    const className = clsx(css.refChip, referenceKind === undefined && css.slashChip);
    parts.push(
      open === undefined ? (
        <span
          key={`${keyPrefix}${tokenStart}`}
          className={className}
          data-ref-chip={chipKind}
          title={label}
        >
          {contents}
        </span>
      ) : (
        <button
          key={`${keyPrefix}${tokenStart}`}
          type="button"
          className={clsx(className, markdownCss.fileMention)}
          data-ref-chip={chipKind}
          title={label}
          onClick={(event) => {
            if (
              event.detail > 1 ||
              (event.detail !== 0 &&
                event.currentTarget.ownerDocument.getSelection()?.isCollapsed === false)
            )
              return;
            open();
          }}
        >
          {contents}
        </button>
      ),
    );
    cursor = end;
  }
  if (parts.length === 0) {
    return (
      <span key={`${keyPrefix}plain`} className={css.plainRun}>
        {text}
      </span>
    );
  }
  if (cursor < text.length) pushPlain(cursor, text.length);
  return <>{parts}</>;
}

/**
 * Split one sent text into inline plain runs, reference chips, and optional fenced code blocks.
 * @param text - the logged model text of the message or queue row.
 * @param sessionLabels - exact session mention labels associated by an adjacent recall.
 * @param slashNames - names a `/name` token may decorate as: the skills the
 * host loaded for this message, or the command a command bubble echoes
 * (unsent queue rows pass none).
 * @param slashKind - the chip kind those tokens render as.
 * @param references - optional file and skill preview actions; session and command tokens stay labels.
 * @param webLinks - enable HTTP(S) anchors in message bubbles; queue previews stay noninteractive.
 * @param unresolvedLabels - delegation labels from a footer removed before this projection.
 * @param fencedCode - render closed triple-backtick blocks as compact recessed code cards; keep false for single-line previews.
 * @returns rendered nodes covering the whole text.
 */
export function projectUserText(
  text: string,
  sessionLabels: readonly string[],
  slashNames: readonly string[] = [],
  slashKind: "skill" | "command" = "skill",
  references?: UserTextReferences,
  webLinks = false,
  unresolvedLabels: readonly string[] = [],
  fencedCode = false,
): ReactNode {
  const sourceText = restoreDelegationMentionCarriers(text);
  const targets =
    sourceText === text
      ? unresolvedLabels.map((label) => ({ label }))
      : parseDelegationMentionFooter(text)?.mentions;
  if (!fencedCode) {
    return projectInlineUserText(
      sourceText,
      sessionLabels,
      slashNames,
      slashKind,
      references,
      webLinks,
      targets,
    );
  }
  const segments = parseFencedCodeBlocks(sourceText);
  if (!segments.some((segment) => segment.kind === "code")) {
    return projectInlineUserText(
      sourceText,
      sessionLabels,
      slashNames,
      slashKind,
      references,
      webLinks,
      targets,
    );
  }
  const nodes: ReactNode[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    if (segment.kind === "code") {
      nodes.push(
        <div
          key={`c${segment.start}`}
          className={css.codeBlock}
          data-user-code-block=""
          data-language={segment.language || undefined}
        >
          {segment.language !== "" && <div className={css.codeLang}>{segment.language}</div>}
          <pre className={css.codePre}>
            <code className={css.codeContent}>{segment.code}</code>
          </pre>
        </div>,
      );
      continue;
    }
    const prevIsCode = i > 0 && segments[i - 1]?.kind === "code";
    const nextIsCode = i < segments.length - 1 && segments[i + 1]?.kind === "code";
    const trimmed = trimCodeAdjacentNewlines(segment.text, prevIsCode, nextIsCode);
    if (trimmed === "") continue;
    nodes.push(
      <div key={`p${segment.start}`} className={css.proseBlock}>
        {projectInlineUserText(
          trimmed,
          sessionLabels,
          slashNames,
          slashKind,
          references,
          webLinks,
          targets,
          `p${segment.start}:`,
        )}
      </div>,
    );
  }
  return <>{nodes}</>;
}
