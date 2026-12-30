/** Offline Office artifact viewer: editorial `.docx` reader and 16:9 `.pptx` presentation stage. */
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  AddIcon,
  AltArrowLeftIcon,
  AltArrowRightIcon,
  CloseIcon,
  DocumentTextIcon,
  DownloadIcon,
  LinkSquareIcon,
  ListIcon,
  MagnifierIcon,
  MinusIcon,
  NotesIcon,
  PanelLeftCloseIcon,
  PresentationGraphIcon,
  RefreshIcon,
  SparklesIcon,
} from "@solar-icons/react/linear";
import { Button, Skeleton, Tooltip, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import { canOpenArtifactLocally, triggerArtifactLocalOpen } from "../artifacts-api-extra.ts";
import { artifactsStore } from "../artifacts-store.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { ArtifactAskAgentPill } from "./ArtifactAskAgentPill.tsx";
import {
  classifyDocumentEntry,
  downloadArtifactBytes,
  formatArtifactByteSize,
  readArtifactFileBytes,
} from "./artifact-binary-reader.ts";
import {
  parseDocxBytes,
  parsePptxBytes,
  type DocxBlock,
  type DocxInline,
  type DocxTableRow,
  type OfficeMediaAsset,
  type ParsedDocxDocument,
  type ParsedPptxDeck,
  type ParsedPptxSlide,
} from "./office-ooxml-parser.ts";
import { buildAskAgentPrompt } from "./viewer-reading-helpers.ts";
import css from "./ArtifactOfficeView.module.css";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

export interface ArtifactOfficeAskPayload {
  readonly quote?: string | undefined;
  readonly location?: string | undefined;
}

export interface ArtifactOfficeViewLabels {
  readonly loading?: string | undefined;
  readonly loadFailed?: string | undefined;
  readonly retry?: string | undefined;
  readonly downloadDocx?: string | undefined;
  readonly downloadPptx?: string | undefined;
  readonly openLocal?: string | undefined;
  readonly openLocalTooltip?: string | undefined;
  readonly openedLocal?: string | undefined;
  readonly revealedLocal?: string | undefined;
  readonly openLocalFailed?: string | undefined;
  readonly wordBadge?: string | undefined;
  readonly pptBadge?: string | undefined;
  readonly searchPlaceholder?: string | undefined;
  readonly searchMatches?: ((count: number) => string) | undefined;
  readonly searchNoMatches?: string | undefined;
  readonly clearSearch?: string | undefined;
  readonly outlineTitle?: string | undefined;
  readonly outlineToggle?: string | undefined;
  readonly slideCounter?: ((current: number, total: number) => string) | undefined;
  readonly prevSlide?: string | undefined;
  readonly nextSlide?: string | undefined;
  readonly toggleFilmstrip?: string | undefined;
  readonly speakerNotes?: string | undefined;
  readonly noSpeakerNotes?: string | undefined;
  readonly emptySlide?: string | undefined;
  readonly untitledSlide?: ((index: number) => string) | undefined;
  readonly zoomOut?: string | undefined;
  readonly zoomIn?: string | undefined;
  readonly askAgent?: string | undefined;
  readonly sentToComposer?: string | undefined;
  readonly copiedToClipboard?: string | undefined;
}

export interface ArtifactOfficeViewProps {
  readonly format?: "docx" | "pptx" | undefined;
  readonly bytes?: Uint8Array<ArrayBuffer> | undefined;
  readonly artifactId?: string | undefined;
  readonly title?: string | undefined;
  readonly version?: number | undefined;
  readonly entryPath?: string | undefined;
  readonly fileName?: string | undefined;
  readonly mediaType?: string | undefined;
  readonly hostId?: string | undefined;
  readonly onAskAgent?: ((payload: ArtifactOfficeAskPayload) => void) | undefined;
  readonly onNotify?: ((text: string, tone?: "success") => void) | undefined;
  readonly t?: ArtifactsTranslate | undefined;
  readonly labels?: ArtifactOfficeViewLabels | undefined;
}

const DEFAULT_LABELS: Required<ArtifactOfficeViewLabels> = {
  loading: "正在离线解析文档…",
  loadFailed: "文档解析失败，可重试或直接下载原文件查看。",
  retry: "重试",
  downloadDocx: "下载 .docx",
  downloadPptx: "下载 .pptx",
  openLocal: "本地打开",
  openLocalTooltip: "用系统默认应用打开",
  openedLocal: "已用默认应用打开",
  revealedLocal: "已在文件夹中显示",
  openLocalFailed: "本机打开失败",
  wordBadge: "Word · .docx",
  pptBadge: "PPT · .pptx",
  searchPlaceholder: "页内检索…",
  searchMatches: (count: number) => `${String(count)} 处匹配`,
  searchNoMatches: "无匹配",
  clearSearch: "清除搜索",
  outlineTitle: "大纲目录",
  outlineToggle: "目录",
  slideCounter: (current: number, total: number) => `第 ${String(current)} / ${String(total)} 页`,
  prevSlide: "上一页",
  nextSlide: "下一页",
  toggleFilmstrip: "缩略图栏",
  speakerNotes: "演讲者备注",
  noSpeakerNotes: "当前幻灯片无演讲者备注。",
  emptySlide: "空白幻灯片",
  untitledSlide: (index: number) => `幻灯片 ${String(index)}`,
  zoomOut: "缩小",
  zoomIn: "放大",
  askAgent: "问智能体",
  sentToComposer: "已填入当前对话输入框",
  copiedToClipboard: "已复制引用内容",
};

function resolveOfficeFormat(
  format: "docx" | "pptx" | undefined,
  entryPath?: string,
  mediaType?: string,
): "docx" | "pptx" {
  if (format === "docx" || format === "pptx") return format;
  const classified = classifyDocumentEntry(entryPath ?? "", mediaType);
  return classified === "pptx" ? "pptx" : "docx";
}

function resolveOfficeFileName(
  format: "docx" | "pptx",
  fileName?: string,
  entryPath?: string,
  title?: string,
): string {
  const ext = `.${format}`;
  const candidate =
    fileName?.trim() ||
    entryPath?.split("/").pop()?.trim() ||
    (title?.trim() ? `${title.trim()}${ext}` : `document${ext}`);
  return candidate.toLowerCase().endsWith(ext) ? candidate : `${candidate}${ext}`;
}

/** Manage object URLs for embedded Office media assets with automatic cleanup. */
function useOfficeMediaUrls(
  media: Readonly<Record<string, OfficeMediaAsset>> | undefined,
): Readonly<Record<string, string>> {
  const [urls, setUrls] = useState<Readonly<Record<string, string>>>({});

  useEffect(() => {
    if (!media || typeof URL === "undefined") {
      setUrls({});
      return;
    }
    const created: Record<string, string> = {};
    for (const [id, asset] of Object.entries(media)) {
      const blob = new Blob([asset.bytes], { type: asset.mediaType });
      created[id] = URL.createObjectURL(blob);
    }
    setUrls(created);
    return () => {
      for (const url of Object.values(created)) {
        URL.revokeObjectURL(url);
      }
    };
  }, [media]);

  return urls;
}

function highlightText(text: string, query: string): ReactNode {
  const needle = query.trim();
  if (needle.length === 0) return text;
  const lowerText = text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  if (!lowerText.includes(lowerNeedle)) return text;

  const nodes: ReactNode[] = [];
  let cursor = 0;
  let key = 0;
  while (cursor < text.length) {
    const idx = lowerText.indexOf(lowerNeedle, cursor);
    if (idx === -1) {
      nodes.push(<Fragment key={key}>{text.slice(cursor)}</Fragment>);
      break;
    }
    if (idx > cursor) {
      nodes.push(<Fragment key={key}>{text.slice(cursor, idx)}</Fragment>);
      key += 1;
    }
    nodes.push(
      <mark key={key} className={css.searchMark}>
        {text.slice(idx, idx + needle.length)}
      </mark>,
    );
    key += 1;
    cursor = idx + needle.length;
  }
  return nodes;
}

function countQueryMatches(haystack: string, query: string): number {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return 0;
  const lower = haystack.toLowerCase();
  let count = 0;
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function renderInlines(
  inlines: readonly DocxInline[],
  mediaUrls: Readonly<Record<string, string>>,
  query: string,
): ReactNode {
  return inlines.map((item, idx) => {
    if (item.kind === "break") return <br key={idx} />;
    if (item.kind === "image") {
      const src = mediaUrls[item.mediaId];
      if (!src) return null;
      return (
        <img
          key={idx}
          src={src}
          alt={item.alt ?? ""}
          className={css.docxInlineImage}
          loading="lazy"
        />
      );
    }

    let node: ReactNode = highlightText(item.text, query);
    if (item.code) {
      node = <code className={css.inlineCode}>{node}</code>;
    }
    if (item.bold) {
      node = <strong>{node}</strong>;
    }
    if (item.italic) {
      node = <em>{node}</em>;
    }
    if (item.underline) {
      node = <span className={css.inlineUnderline}>{node}</span>;
    }
    if (item.strike) {
      node = <span className={css.inlineStrike}>{node}</span>;
    }
    if (item.href) {
      node = (
        <a
          key={idx}
          href={item.href}
          target="_blank"
          rel="noopener noreferrer"
          className={css.inlineLink}
        >
          {node}
        </a>
      );
    }
    return <Fragment key={idx}>{node}</Fragment>;
  });
}

function OfficeTableView({
  rows,
  mediaUrls,
  query,
}: {
  readonly rows: readonly DocxTableRow[];
  readonly mediaUrls: Readonly<Record<string, string>>;
  readonly query: string;
}): ReactNode {
  return (
    <div className={css.tableScroll}>
      <table className={css.officeTable}>
        <tbody>
          {rows.map((row, rowIdx) => (
            <tr key={rowIdx}>
              {row.cells.map((cell, cellIdx) => {
                const Tag = cell.isHeader || row.isHeader ? "th" : "td";
                return (
                  <Tag key={cellIdx} colSpan={cell.colSpan > 1 ? cell.colSpan : undefined}>
                    {cell.paragraphs.length > 0
                      ? cell.paragraphs.map((para, pIdx) => (
                          <p key={pIdx} className={css.cellParagraph}>
                            {renderInlines(para.runs, mediaUrls, query)}
                          </p>
                        ))
                      : "\u00A0"}
                  </Tag>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

type GroupedDocxEntry =
  | { readonly kind: "block"; readonly block: DocxBlock; readonly key: number }
  | {
      readonly kind: "list";
      readonly ordered: boolean;
      readonly items: readonly Extract<DocxBlock, { readonly kind: "list_item" }>[];
      readonly key: number;
    };

function groupDocxBlocks(blocks: readonly DocxBlock[]): readonly GroupedDocxEntry[] {
  const out: GroupedDocxEntry[] = [];
  let idx = 0;
  while (idx < blocks.length) {
    const block = blocks[idx]!;
    if (block.kind === "list_item") {
      const ordered = block.ordered;
      const items: Extract<DocxBlock, { readonly kind: "list_item" }>[] = [block];
      let next = idx + 1;
      while (next < blocks.length) {
        const candidate = blocks[next]!;
        if (candidate.kind === "list_item" && candidate.ordered === ordered) {
          items.push(candidate);
          next += 1;
        } else {
          break;
        }
      }
      out.push({ kind: "list", ordered, items, key: idx });
      idx = next;
    } else {
      out.push({ kind: "block", block, key: idx });
      idx += 1;
    }
  }
  return out;
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

/* ==================== Word (.docx) Surface ==================== */

function DocxReaderSurface({
  doc,
  byteLength,
  mediaUrls,
  labels,
  canOpenLocal,
  onOpenLocal,
  onDownload,
  onAskAgentClick,
  embeddedAskPill,
}: {
  readonly doc: ParsedDocxDocument;
  readonly byteLength: number;
  readonly mediaUrls: Readonly<Record<string, string>>;
  readonly labels: Required<ArtifactOfficeViewLabels>;
  readonly canOpenLocal: boolean;
  readonly onOpenLocal: () => void;
  readonly onDownload: () => void;
  readonly onAskAgentClick: (location?: string) => void;
  readonly embeddedAskPill: ReactNode;
}): ReactNode {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [outlineOpen, setOutlineOpen] = useState(() => doc.headings.length > 0);
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(
    () => doc.headings[0]?.id ?? null,
  );
  const [zoomPercent, setZoomPercent] = useState(100);

  const groupedBlocks = useMemo(() => groupDocxBlocks(doc.blocks), [doc.blocks]);
  const matchCount = useMemo(
    () => countQueryMatches(doc.plainText, searchQuery),
    [doc.plainText, searchQuery],
  );

  const scrollToHeading = useCallback((id: string) => {
    setActiveHeadingId(id);
    const el = scrollRef.current?.querySelector<HTMLElement>(
      `[data-docx-heading-id="${CSS.escape(id)}"]`,
    );
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  const paperStyle = {
    "--office-doc-zoom": String(zoomPercent / 100),
  } as CSSProperties;

  return (
    <>
      <div className={css.topBar}>
        <div className={css.topBarLeft}>
          <span className={css.formatBadge}>
            <UiIcon icon={DocumentTextIcon} size={13} />
            <span>{labels.wordBadge}</span>
          </span>
          {byteLength > 0 && (
            <span className={css.sizeLabel}>{formatArtifactByteSize(byteLength)}</span>
          )}
          {doc.headings.length > 0 && (
            <Button
              variant={outlineOpen ? "tinted" : "ghost"}
              size="sm"
              icon={<UiIcon icon={ListIcon} size={13} />}
              onClick={() => setOutlineOpen((prev) => !prev)}
            >
              {labels.outlineToggle}
            </Button>
          )}
        </div>

        <div className={css.topBarRight}>
          <div className={css.searchWrap}>
            <UiIcon icon={MagnifierIcon} size={13} />
            <input
              type="text"
              className={css.searchInput}
              value={searchQuery}
              placeholder={labels.searchPlaceholder}
              aria-label={labels.searchPlaceholder}
              onChange={(event) => setSearchQuery(event.currentTarget.value)}
            />
            {searchQuery.trim().length > 0 && (
              <>
                <span className={css.searchCount}>
                  {matchCount > 0 ? labels.searchMatches(matchCount) : labels.searchNoMatches}
                </span>
                <button
                  type="button"
                  className={css.searchClearBtn}
                  aria-label={labels.clearSearch}
                  onClick={() => setSearchQuery("")}
                >
                  <UiIcon icon={CloseIcon} size={12} />
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      <div className={css.docxShell}>
        {outlineOpen && doc.headings.length > 0 && (
          <aside className={css.docxOutlineRail} aria-label={labels.outlineTitle}>
            <div className={css.docxOutlineHeader}>{labels.outlineTitle}</div>
            <div className={css.docxOutlineList}>
              {doc.headings.map((heading) => (
                <button
                  key={heading.id}
                  type="button"
                  className={clsx(
                    css.docxOutlineItem,
                    activeHeadingId === heading.id && css.docxOutlineItemActive,
                  )}
                  style={
                    { "--outline-depth": String(Math.max(0, heading.level - 1)) } as CSSProperties
                  }
                  title={heading.text}
                  onClick={() => scrollToHeading(heading.id)}
                >
                  {heading.text}
                </button>
              ))}
            </div>
          </aside>
        )}

        <div ref={scrollRef} className={css.docxScrollport}>
          <article className={css.docxPaper} style={paperStyle}>
            {groupedBlocks.map((entry) => {
              if (entry.kind === "list") {
                const ListTag = entry.ordered ? "ol" : "ul";
                return (
                  <ListTag key={entry.key} className={css.docxList}>
                    {entry.items.map((item, itemIdx) => (
                      <li
                        key={itemIdx}
                        className={css.docxListItem}
                        style={{ "--list-level": String(item.level) } as CSSProperties}
                      >
                        {renderInlines(item.runs, mediaUrls, searchQuery)}
                      </li>
                    ))}
                  </ListTag>
                );
              }

              const { block } = entry;
              switch (block.kind) {
                case "heading": {
                  const className =
                    block.level === 1
                      ? css.docxH1
                      : block.level === 2
                        ? css.docxH2
                        : block.level === 3
                          ? css.docxH3
                          : css.docxH4;
                  const HeadingTag =
                    block.level === 1
                      ? "h1"
                      : block.level === 2
                        ? "h2"
                        : block.level === 3
                          ? "h3"
                          : block.level === 4
                            ? "h4"
                            : block.level === 5
                              ? "h5"
                              : "h6";
                  return (
                    <HeadingTag
                      key={entry.key}
                      className={className}
                      data-docx-heading-id={block.id}
                    >
                      {renderInlines(block.runs, mediaUrls, searchQuery)}
                    </HeadingTag>
                  );
                }
                case "paragraph":
                  return (
                    <p
                      key={entry.key}
                      className={css.docxParagraph}
                      style={block.align ? { textAlign: block.align } : undefined}
                    >
                      {renderInlines(block.runs, mediaUrls, searchQuery)}
                    </p>
                  );
                case "table":
                  return (
                    <OfficeTableView
                      key={entry.key}
                      rows={block.rows}
                      mediaUrls={mediaUrls}
                      query={searchQuery}
                    />
                  );
                case "page_break":
                  return <hr key={entry.key} className={css.docxPageBreak} />;
                case "image": {
                  const src = mediaUrls[block.mediaId];
                  if (!src) return null;
                  return (
                    <figure key={entry.key} className={css.docxFigure}>
                      <img
                        src={src}
                        alt={block.alt ?? ""}
                        className={css.docxImage}
                        loading="lazy"
                      />
                      {block.alt && (
                        <figcaption className={css.docxCaption}>{block.alt}</figcaption>
                      )}
                    </figure>
                  );
                }
                default:
                  return null;
              }
            })}
          </article>
        </div>

        <div className={css.floatingPill} role="toolbar" aria-label="Word controls">
          <button
            type="button"
            className={css.pillBtn}
            disabled={zoomPercent <= 80}
            aria-label={labels.zoomOut}
            title={labels.zoomOut}
            onClick={() => setZoomPercent((z) => Math.max(80, z - 10))}
          >
            <UiIcon icon={MinusIcon} size={14} />
          </button>
          <button
            type="button"
            className={css.pillBtn}
            onClick={() => setZoomPercent(100)}
            title="100%"
          >
            {zoomPercent}%
          </button>
          <button
            type="button"
            className={css.pillBtn}
            disabled={zoomPercent >= 140}
            aria-label={labels.zoomIn}
            title={labels.zoomIn}
            onClick={() => setZoomPercent((z) => Math.min(140, z + 10))}
          >
            <UiIcon icon={AddIcon} size={14} />
          </button>

          <span className={css.pillDivider} aria-hidden="true" />

          {embeddedAskPill ?? (
            <button
              type="button"
              className={css.pillBtn}
              onClick={() => onAskAgentClick(activeHeadingId ?? undefined)}
            >
              <span className={css.pillAskIcon} aria-hidden="true">
                <UiIcon icon={SparklesIcon} size={13} />
              </span>
              <span>{labels.askAgent}</span>
            </button>
          )}

          {canOpenLocal ? (
            <Tooltip label={labels.openLocalTooltip}>
              <button type="button" className={css.pillBtn} onClick={onOpenLocal}>
                <UiIcon icon={LinkSquareIcon} size={14} />
                <span>{labels.openLocal}</span>
              </button>
            </Tooltip>
          ) : (
            <button type="button" className={css.pillBtn} onClick={onDownload}>
              <UiIcon icon={DownloadIcon} size={14} />
              <span>{labels.downloadDocx}</span>
            </button>
          )}
        </div>
      </div>
    </>
  );
}

/* ==================== PowerPoint (.pptx) Presentation Stage ==================== */

function SlideCanvasContent({
  slide,
  mediaUrls,
  emptyLabel,
}: {
  readonly slide: ParsedPptxSlide;
  readonly mediaUrls: Readonly<Record<string, string>>;
  readonly emptyLabel: string;
}): ReactNode {
  const titleBlocks = slide.elements.filter(
    (el): el is Extract<typeof el, { readonly kind: "text" }> =>
      el.kind === "text" && el.role === "title",
  );
  const subtitleBlocks = slide.elements.filter(
    (el): el is Extract<typeof el, { readonly kind: "text" }> =>
      el.kind === "text" && el.role === "subtitle",
  );
  const bodyBlocks = slide.elements.filter(
    (el) => !(el.kind === "text" && (el.role === "title" || el.role === "subtitle")),
  );
  const contentTextAndTables = bodyBlocks.filter((el) => el.kind !== "image");
  const imageBlocks = bodyBlocks.filter(
    (el): el is Extract<typeof el, { readonly kind: "image" }> => el.kind === "image",
  );

  const hasSplitLayout = contentTextAndTables.length > 0 && imageBlocks.length > 0;
  const isEmpty = slide.elements.length === 0;

  if (isEmpty) {
    return <div className={css.slideEmpty}>{emptyLabel}</div>;
  }

  return (
    <>
      {(titleBlocks.length > 0 || subtitleBlocks.length > 0) && (
        <header className={css.slideHeader}>
          {titleBlocks.map((block, bIdx) => (
            <h2 key={bIdx} className={css.slideTitle}>
              {block.paragraphs.map((p, pIdx) => (
                <Fragment key={pIdx}>
                  {pIdx > 0 && <br />}
                  {renderInlines(p.runs, mediaUrls, "")}
                </Fragment>
              ))}
            </h2>
          ))}
          {subtitleBlocks.map((block, bIdx) => (
            <p key={bIdx} className={css.slideSubtitle}>
              {block.paragraphs.map((p, pIdx) => (
                <Fragment key={pIdx}>
                  {pIdx > 0 && <br />}
                  {renderInlines(p.runs, mediaUrls, "")}
                </Fragment>
              ))}
            </p>
          ))}
        </header>
      )}

      {bodyBlocks.length > 0 && (
        <div className={clsx(css.slideBodyGrid, hasSplitLayout && css.slideBodySplit)}>
          {contentTextAndTables.length > 0 && (
            <div className={css.slideTextColumn}>
              {contentTextAndTables.map((el, elIdx) => {
                if (el.kind === "table") {
                  return (
                    <OfficeTableView key={elIdx} rows={el.rows} mediaUrls={mediaUrls} query="" />
                  );
                }
                if (el.kind !== "text") return null;
                if (el.role === "caption") {
                  return (
                    <p key={elIdx} className={css.slideCaption}>
                      {el.paragraphs.map((p) => p.text).join(" ")}
                    </p>
                  );
                }
                let orderedCounter = 0;
                return (
                  <div key={elIdx} className={css.slideTextBlock}>
                    {el.paragraphs.map((para, pIdx) => {
                      if (para.bullet === "ordered") {
                        orderedCounter += 1;
                        return (
                          <div
                            key={pIdx}
                            className={css.slideBulletRow}
                            style={{ "--slide-level": String(para.level) } as CSSProperties}
                          >
                            <span className={css.slideBulletNum}>{orderedCounter}.</span>
                            <span>{renderInlines(para.runs, mediaUrls, "")}</span>
                          </div>
                        );
                      }
                      orderedCounter = 0;
                      if (para.bullet === "unordered" || para.level > 0) {
                        return (
                          <div
                            key={pIdx}
                            className={css.slideBulletRow}
                            style={{ "--slide-level": String(para.level) } as CSSProperties}
                          >
                            <span className={css.slideBulletDot} aria-hidden="true" />
                            <span>{renderInlines(para.runs, mediaUrls, "")}</span>
                          </div>
                        );
                      }
                      return (
                        <p
                          key={pIdx}
                          className={css.slideParagraph}
                          style={
                            {
                              "--slide-level": String(para.level),
                              ...(para.align ? { textAlign: para.align } : {}),
                            } as CSSProperties
                          }
                        >
                          {renderInlines(para.runs, mediaUrls, "")}
                        </p>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}

          {imageBlocks.length > 0 && (
            <div className={css.slideMediaColumn}>
              {imageBlocks.map((img, idx) => {
                const src = mediaUrls[img.mediaId];
                if (!src) return null;
                return (
                  <figure key={idx} className={css.slideImageCard}>
                    <img src={src} alt={img.alt ?? ""} className={css.slideImage} loading="lazy" />
                    {img.alt && <figcaption className={css.docxCaption}>{img.alt}</figcaption>}
                  </figure>
                );
              })}
            </div>
          )}
        </div>
      )}
    </>
  );
}

function PptxStageSurface({
  deck,
  byteLength,
  mediaUrls,
  labels,
  canOpenLocal,
  onOpenLocal,
  onDownload,
  onAskAgentClick,
  embeddedAskPill,
}: {
  readonly deck: ParsedPptxDeck;
  readonly byteLength: number;
  readonly mediaUrls: Readonly<Record<string, string>>;
  readonly labels: Required<ArtifactOfficeViewLabels>;
  readonly canOpenLocal: boolean;
  readonly onOpenLocal: () => void;
  readonly onDownload: () => void;
  readonly onAskAgentClick: (location?: string) => void;
  readonly embeddedAskPill: ReactNode;
}): ReactNode {
  const [slideIdx, setSlideIdx] = useState(0);
  const [filmstripOpen, setFilmstripOpen] = useState(true);
  const [notesOpen, setNotesOpen] = useState(false);
  const [zoomPercent, setZoomPercent] = useState(100);
  const filmstripRef = useRef<HTMLDivElement | null>(null);

  const totalSlides = deck.slides.length;
  const safeIdx = Math.max(0, Math.min(totalSlides - 1, slideIdx));
  const currentSlide = deck.slides[safeIdx];

  useEffect(() => {
    setSlideIdx(0);
  }, [deck]);

  // Keyboard ArrowLeft / ArrowRight navigation.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableKeyboardTarget(event.target)) return;
      if (event.key === "ArrowRight" || event.key === "PageDown") {
        event.preventDefault();
        setSlideIdx((prev) => Math.min(totalSlides - 1, prev + 1));
      } else if (event.key === "ArrowLeft" || event.key === "PageUp") {
        event.preventDefault();
        setSlideIdx((prev) => Math.max(0, prev - 1));
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [totalSlides]);

  // Keep active thumbnail visible in filmstrip.
  useEffect(() => {
    const activeThumb = filmstripRef.current?.querySelector<HTMLElement>(
      `[data-slide-thumb="${String(safeIdx)}"]`,
    );
    activeThumb?.scrollIntoView({ block: "nearest" });
  }, [safeIdx]);

  const stageStyle = {
    "--slide-aspect": `${String(deck.slideWidthEmu)} / ${String(deck.slideHeightEmu)}`,
    "--slide-zoom": String(zoomPercent / 100),
    "--office-doc-zoom": String(zoomPercent / 100),
  } as CSSProperties;

  const hasCurrentNotes = Boolean(currentSlide && currentSlide.notes.trim().length > 0);

  return (
    <>
      <div className={css.topBar}>
        <div className={css.topBarLeft}>
          <span className={css.formatBadge}>
            <UiIcon icon={PresentationGraphIcon} size={13} />
            <span>{labels.pptBadge}</span>
          </span>
          {byteLength > 0 && (
            <span className={css.sizeLabel}>{formatArtifactByteSize(byteLength)}</span>
          )}
          <span className={css.sizeLabel}>{labels.slideCounter(safeIdx + 1, totalSlides)}</span>
        </div>
      </div>

      <div className={css.pptxShell}>
        {filmstripOpen && (
          <aside ref={filmstripRef} className={css.filmstrip} aria-label={labels.toggleFilmstrip}>
            {deck.slides.map((slide, idx) => {
              const active = idx === safeIdx;
              const slideLabel = slide.title || labels.untitledSlide(slide.index);
              const snippet = slide.plainText
                .split("\n")
                .find((line) => line.trim() !== slide.title.trim());
              return (
                <button
                  key={slide.index}
                  type="button"
                  data-slide-thumb={idx}
                  aria-current={active ? "page" : undefined}
                  className={clsx(css.thumbBtn, active && css.thumbBtnActive)}
                  onClick={() => setSlideIdx(idx)}
                >
                  <div className={css.thumbPreview}>
                    <span className={css.thumbTitle}>{slideLabel}</span>
                    {snippet && <span className={css.thumbSnippet}>{snippet}</span>}
                  </div>
                  <div className={css.thumbFooter}>
                    <span className={css.thumbIndex}>{String(slide.index).padStart(2, "0")}</span>
                    {slide.notes.trim().length > 0 && (
                      <span
                        className={css.thumbNotesDot}
                        title={labels.speakerNotes}
                        aria-hidden="true"
                      />
                    )}
                  </div>
                </button>
              );
            })}
          </aside>
        )}

        <div className={css.pptxMain}>
          <div className={css.slideViewport}>
            {currentSlide !== undefined && (
              <section
                className={css.slideStageCard}
                style={stageStyle}
                aria-label={labels.slideCounter(safeIdx + 1, totalSlides)}
              >
                <SlideCanvasContent
                  slide={currentSlide}
                  mediaUrls={mediaUrls}
                  emptyLabel={labels.emptySlide}
                />
              </section>
            )}
          </div>

          {notesOpen && currentSlide !== undefined && (
            <section className={css.notesDrawer} aria-label={labels.speakerNotes}>
              <div className={css.notesHeader}>
                <UiIcon icon={NotesIcon} size={13} />
                <span>{labels.speakerNotes}</span>
              </div>
              <p className={css.notesText}>
                {hasCurrentNotes ? currentSlide.notes : labels.noSpeakerNotes}
              </p>
            </section>
          )}
        </div>

        <div className={css.floatingPill} role="toolbar" aria-label="Presentation controls">
          <button
            type="button"
            className={clsx(css.pillBtn, filmstripOpen && css.pillBtnActive)}
            aria-pressed={filmstripOpen}
            title={labels.toggleFilmstrip}
            aria-label={labels.toggleFilmstrip}
            onClick={() => setFilmstripOpen((prev) => !prev)}
          >
            <UiIcon icon={PanelLeftCloseIcon} size={14} />
          </button>

          <button
            type="button"
            className={css.pillBtn}
            disabled={safeIdx <= 0}
            aria-label={labels.prevSlide}
            title={labels.prevSlide}
            onClick={() => setSlideIdx((prev) => Math.max(0, prev - 1))}
          >
            <UiIcon icon={AltArrowLeftIcon} size={14} />
          </button>

          <span className={css.pillCounter}>{labels.slideCounter(safeIdx + 1, totalSlides)}</span>

          <button
            type="button"
            className={css.pillBtn}
            disabled={safeIdx >= totalSlides - 1}
            aria-label={labels.nextSlide}
            title={labels.nextSlide}
            onClick={() => setSlideIdx((prev) => Math.min(totalSlides - 1, prev + 1))}
          >
            <UiIcon icon={AltArrowRightIcon} size={14} />
          </button>

          <span className={css.pillDivider} aria-hidden="true" />

          <button
            type="button"
            className={clsx(css.pillBtn, notesOpen && css.pillBtnActive)}
            aria-pressed={notesOpen}
            title={labels.speakerNotes}
            onClick={() => setNotesOpen((prev) => !prev)}
          >
            <UiIcon icon={NotesIcon} size={14} />
            <span>{labels.speakerNotes}</span>
            {hasCurrentNotes && <span className={css.thumbNotesDot} aria-hidden="true" />}
          </button>

          <button
            type="button"
            className={css.pillBtn}
            disabled={zoomPercent <= 75}
            aria-label={labels.zoomOut}
            title={labels.zoomOut}
            onClick={() => setZoomPercent((z) => Math.max(75, z - 15))}
          >
            <UiIcon icon={MinusIcon} size={14} />
          </button>
          <button
            type="button"
            className={css.pillBtn}
            onClick={() => setZoomPercent(100)}
            title="100%"
          >
            {zoomPercent}%
          </button>
          <button
            type="button"
            className={css.pillBtn}
            disabled={zoomPercent >= 145}
            aria-label={labels.zoomIn}
            title={labels.zoomIn}
            onClick={() => setZoomPercent((z) => Math.min(145, z + 15))}
          >
            <UiIcon icon={AddIcon} size={14} />
          </button>

          <span className={css.pillDivider} aria-hidden="true" />

          {embeddedAskPill ?? (
            <button
              type="button"
              className={css.pillBtn}
              onClick={() => onAskAgentClick(`第 ${String(safeIdx + 1)} 页`)}
            >
              <span className={css.pillAskIcon} aria-hidden="true">
                <UiIcon icon={SparklesIcon} size={13} />
              </span>
              <span>{labels.askAgent}</span>
            </button>
          )}

          {canOpenLocal ? (
            <Tooltip label={labels.openLocalTooltip}>
              <button type="button" className={css.pillBtn} onClick={onOpenLocal}>
                <UiIcon icon={LinkSquareIcon} size={14} />
                <span>{labels.openLocal}</span>
              </button>
            </Tooltip>
          ) : (
            <button type="button" className={css.pillBtn} onClick={onDownload}>
              <UiIcon icon={DownloadIcon} size={14} />
              <span>{labels.downloadPptx}</span>
            </button>
          )}
        </div>
      </div>
    </>
  );
}

/* ==================== Root Office Viewer ==================== */

export function ArtifactOfficeView({
  format: explicitFormat,
  bytes: externalBytes,
  artifactId,
  title,
  version,
  entryPath,
  fileName,
  mediaType,
  hostId,
  onAskAgent,
  onNotify,
  t,
  labels: customLabels,
}: ArtifactOfficeViewProps): ReactNode {
  const labels = useMemo<Required<ArtifactOfficeViewLabels>>(() => {
    const isZh = t !== undefined ? /[\u4e00-\u9fff]/u.test(t("action.openLocal")) : true;
    return {
      ...DEFAULT_LABELS,
      ...(t !== undefined
        ? {
            openLocal: t("action.openLocal"),
            openLocalTooltip: isZh ? "用系统默认应用打开" : "Open with default app",
            openedLocal: t("toast.openedLocal"),
            revealedLocal: t("toast.revealedLocal"),
            openLocalFailed: t("toast.openLocalFailed"),
          }
        : {}),
      ...customLabels,
    };
  }, [customLabels, t]);
  const format = resolveOfficeFormat(explicitFormat, entryPath, mediaType);
  const downloadName = resolveOfficeFileName(format, fileName, entryPath, title);
  const canOpenLocal = Boolean(artifactId) && canOpenArtifactLocally(hostId);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const [fetchedBytes, setFetchedBytes] = useState<Uint8Array<ArrayBuffer> | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const activeBytes = externalBytes ?? fetchedBytes;

  useEffect(() => {
    if (externalBytes !== undefined) {
      setFetchedBytes(null);
      setFetchError(null);
      setFetching(false);
      return;
    }
    if (!artifactId) {
      setFetchedBytes(null);
      setFetchError(labels.loadFailed);
      setFetching(false);
      return;
    }

    const controller = new AbortController();
    setFetching(true);
    setFetchError(null);
    void readArtifactFileBytes(artifactId, {
      version,
      path: entryPath,
      hostId,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        setFetchedBytes(res.bytes);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setFetchedBytes(null);
        setFetchError(error instanceof Error ? error.message : labels.loadFailed);
      })
      .finally(() => {
        if (!controller.signal.aborted) setFetching(false);
      });

    return () => {
      controller.abort();
    };
  }, [artifactId, attempt, entryPath, externalBytes, hostId, labels.loadFailed, version]);

  const parsedResult = useMemo(() => {
    if (activeBytes === null || activeBytes === undefined) {
      return { doc: null, error: null as string | null };
    }
    try {
      const parsed = format === "pptx" ? parsePptxBytes(activeBytes) : parseDocxBytes(activeBytes);
      return { doc: parsed, error: null as string | null };
    } catch (error: unknown) {
      return {
        doc: null,
        error: error instanceof Error ? error.message : labels.loadFailed,
      };
    }
  }, [activeBytes, format, labels.loadFailed]);

  const mediaUrls = useOfficeMediaUrls(parsedResult.doc?.media);

  const handleDownload = useCallback(() => {
    if (activeBytes === null || activeBytes === undefined) return;
    downloadArtifactBytes(activeBytes, downloadName, format === "pptx" ? PPTX_MIME : DOCX_MIME);
  }, [activeBytes, downloadName, format]);

  const handleOpenLocal = useCallback(() => {
    if (!artifactId) {
      handleDownload();
      return;
    }
    void triggerArtifactLocalOpen({
      artifactId,
      version,
      path: entryPath,
      mode: "open",
      hostId,
      onFallbackDownload: handleDownload,
      onNotify,
      labels: {
        openedLocal: labels.openedLocal,
        revealedLocal: labels.revealedLocal,
        openLocalFailed: labels.openLocalFailed,
      },
    });
  }, [
    artifactId,
    entryPath,
    handleDownload,
    hostId,
    labels.openLocalFailed,
    labels.openedLocal,
    labels.revealedLocal,
    onNotify,
    version,
  ]);

  const handleAskAgentClick = useCallback(
    (location?: string) => {
      let quote: string | undefined;
      if (typeof document !== "undefined" && stageRef.current !== null) {
        const selection = document.getSelection();
        if (
          selection !== null &&
          !selection.isCollapsed &&
          selection.anchorNode !== null &&
          stageRef.current.contains(selection.anchorNode)
        ) {
          const text = selection.toString().replace(/\s+/gu, " ").trim();
          if (text.length > 0) quote = text.slice(0, 600);
        }
      }
      if (onAskAgent !== undefined) {
        onAskAgent({ quote, location });
        return;
      }
      const locationPrefix = location ? `（${location}）` : "";
      const instruction = quote
        ? `请结合${locationPrefix}选中的内容帮我解释或提出修改建议：\n> ${quote}`
        : `请帮我总结或审阅这份文档${locationPrefix}。`;
      const prompt = artifactId
        ? buildAskAgentPrompt({
            artifactId,
            title: title ?? downloadName,
            version: version ?? 1,
            instruction,
          })
        : instruction;
      const inserted = artifactsStore.insertTextIntoActiveComposer(prompt);
      if (inserted) {
        onNotify?.(labels.sentToComposer, "success");
        return;
      }
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(prompt).then(
          () => onNotify?.(labels.copiedToClipboard, "success"),
          () => undefined,
        );
      }
    },
    [
      artifactId,
      downloadName,
      labels.copiedToClipboard,
      labels.sentToComposer,
      onAskAgent,
      onNotify,
      title,
      version,
    ],
  );

  const embeddedAskPill =
    onAskAgent === undefined &&
    artifactId !== undefined &&
    t !== undefined &&
    onNotify !== undefined ? (
      <ArtifactAskAgentPill
        artifactId={artifactId}
        title={title ?? downloadName}
        version={version ?? 1}
        variant="dock"
        onNotify={onNotify}
        t={t}
      />
    ) : null;

  const displayError = fetchError ?? parsedResult.error;
  const byteLength = activeBytes?.byteLength ?? 0;

  return (
    <div ref={stageRef} className={css.stage} data-artifact-office-view={format}>
      {fetching ? (
        <div className={css.loadingWrap} role="status" aria-live="polite">
          <Skeleton height={24} />
          <Skeleton height={16} />
          <Skeleton height={280} />
        </div>
      ) : displayError !== null ? (
        <div className={css.stateBox} role="alert">
          <p className={css.stateTitle}>{displayError}</p>
          <div className={css.stateActions}>
            <Button
              variant="outline"
              size="sm"
              icon={<UiIcon icon={RefreshIcon} size={14} />}
              onClick={() => setAttempt((prev) => prev + 1)}
            >
              {labels.retry}
            </Button>
            {canOpenLocal ? (
              <Button
                variant="tinted"
                size="sm"
                icon={<UiIcon icon={LinkSquareIcon} size={14} />}
                onClick={handleOpenLocal}
              >
                {labels.openLocal}
              </Button>
            ) : (
              activeBytes !== null &&
              activeBytes !== undefined && (
                <Button
                  variant="tinted"
                  size="sm"
                  icon={<UiIcon icon={DownloadIcon} size={14} />}
                  onClick={handleDownload}
                >
                  {format === "pptx" ? labels.downloadPptx : labels.downloadDocx}
                </Button>
              )
            )}
          </div>
        </div>
      ) : parsedResult.doc !== null && parsedResult.doc.format === "docx" ? (
        <DocxReaderSurface
          doc={parsedResult.doc}
          byteLength={byteLength}
          mediaUrls={mediaUrls}
          labels={labels}
          canOpenLocal={canOpenLocal}
          onOpenLocal={handleOpenLocal}
          onDownload={handleDownload}
          onAskAgentClick={handleAskAgentClick}
          embeddedAskPill={embeddedAskPill}
        />
      ) : parsedResult.doc !== null && parsedResult.doc.format === "pptx" ? (
        <PptxStageSurface
          deck={parsedResult.doc}
          byteLength={byteLength}
          mediaUrls={mediaUrls}
          labels={labels}
          canOpenLocal={canOpenLocal}
          onOpenLocal={handleOpenLocal}
          onDownload={handleDownload}
          onAskAgentClick={handleAskAgentClick}
          embeddedAskPill={embeddedAskPill}
        />
      ) : null}
    </div>
  );
}
