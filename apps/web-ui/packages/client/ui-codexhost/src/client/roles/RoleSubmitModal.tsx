/** Guided modal that pre-fills GitHub Role submissions from an existing local Role and assists with custom portraits. */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import type { AgentRole } from "@codexhost/shared-contracts";
import { isRelayV2NoSw } from "@deepseek-ai/dsh-client-store";
import {
  Button,
  Checkbox,
  Modal,
  ROLE_ACCENT_SWATCHES,
  RoleAvatar,
  RoleBadgeGlyph,
  roleAvatarUrl,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { downloadViaBlobFetch } from "../relay-v2-download.ts";
import { RoleHarnessIcon } from "./RoleHarnessIcon.tsx";
import { buildRoleSubmissionMarkdown, buildRoleSubmitUrl } from "./role-submit.ts";
import css from "./RoleSubmitModal.module.css";

const AUTHOR_STORAGE_KEY = "codexhost.roles.submitAuthor";

function readRememberedAuthor(): string {
  try {
    return typeof localStorage === "undefined"
      ? ""
      : (localStorage.getItem(AUTHOR_STORAGE_KEY) ?? "");
  } catch {
    return "";
  }
}

function saveRememberedAuthor(author: string): void {
  try {
    if (typeof localStorage === "undefined") return;
    const trimmed = author.trim();
    if (trimmed.length > 0) {
      localStorage.setItem(AUTHOR_STORAGE_KEY, trimmed);
    }
  } catch {
    /* ignore storage errors */
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

async function blobToPng(blob: Blob): Promise<Blob> {
  if (blob.type === "image/png") return blob;
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas unavailable");
    ctx.drawImage(bitmap, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (result) => (result ? resolve(result) : reject(new Error("PNG encode failed"))),
        "image/png",
      );
    });
  } finally {
    bitmap.close();
  }
}

export interface RoleSubmitModalProps {
  readonly open: boolean;
  readonly roles: readonly AgentRole[];
  readonly initialSlug: string | null;
  readonly harnessLabelOf: (harnessId: string) => string;
  readonly onClose: () => void;
  readonly t: TranslateNS<"codexhostRoles">;
}

export function RoleSubmitModal({
  open,
  roles,
  initialSlug,
  harnessLabelOf,
  onClose,
  t,
}: RoleSubmitModalProps): ReactNode {
  const usageId = useId();
  const authorId = useId();

  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [includeRecommendedHarness, setIncludeRecommendedHarness] = useState(true);
  const [realWorldUsage, setRealWorldUsage] = useState("");
  const [author, setAuthor] = useState("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [copyingAvatar, setCopyingAvatar] = useState(false);
  const userChoseBlankRef = useRef(false);
  const rolesRef = useRef(roles);
  rolesRef.current = roles;

  useEffect(() => {
    if (!open) return;
    userChoseBlankRef.current = false;
    const currentRoles = rolesRef.current;
    const matched =
      initialSlug !== null ? currentRoles.find((r) => r.slug === initialSlug) : undefined;
    const fallbackRole =
      matched ??
      currentRoles.find((r) => r.avatar.startsWith("custom:")) ??
      currentRoles[0] ??
      null;
    setSelectedSlug(fallbackRole?.slug ?? null);
    setIncludeRecommendedHarness(true);
    setRealWorldUsage("");
    setAuthor(readRememberedAuthor());
    setStatusMessage(null);
    setCopyingAvatar(false);
  }, [open, initialSlug]);

  useEffect(() => {
    if (!open || selectedSlug !== null || userChoseBlankRef.current || roles.length === 0) return;
    const matched = initialSlug !== null ? roles.find((r) => r.slug === initialSlug) : undefined;
    const fallbackRole =
      matched ?? roles.find((r) => r.avatar.startsWith("custom:")) ?? roles[0] ?? null;
    if (fallbackRole !== null) {
      setSelectedSlug(fallbackRole.slug);
    }
  }, [open, initialSlug, roles, selectedSlug]);

  const selectedRole = useMemo(
    () => (selectedSlug === null ? null : (roles.find((r) => r.slug === selectedSlug) ?? null)),
    [roles, selectedSlug],
  );

  const built = useMemo(
    () =>
      buildRoleSubmitUrl({
        role: selectedRole,
        includeRecommendedHarness,
        realWorldUsage,
        author,
      }),
    [selectedRole, includeRecommendedHarness, realWorldUsage, author],
  );

  const isCustomAvatar = selectedRole !== null && selectedRole.avatar.startsWith("custom:");
  const customAvatarHref = isCustomAvatar ? roleAvatarUrl(selectedRole.avatar) : "";
  const customAvatarExt = isCustomAvatar
    ? (selectedRole.avatar.split(".").pop()?.toLowerCase() ?? "png")
    : "png";

  const handleCopyAvatarImage = async () => {
    if (!isCustomAvatar || copyingAvatar) return;
    setCopyingAvatar(true);
    setStatusMessage(null);
    try {
      const response = await fetch(customAvatarHref, { credentials: "same-origin" });
      if (!response.ok) throw new Error("fetch failed");
      const rawBlob = await response.blob();
      const pngBlob = await blobToPng(rawBlob);
      if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
        throw new Error("clipboard image unsupported");
      }
      await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
      setStatusMessage(t("submitModal.avatarCopied"));
    } catch {
      setStatusMessage(t("submitModal.avatarCopyFallback"));
    } finally {
      setCopyingAvatar(false);
    }
  };

  const handleDownloadAvatar = async () => {
    if (!isCustomAvatar || selectedRole === null) return;
    const fileName = `${selectedRole.slug}.${customAvatarExt}`;
    if (isRelayV2NoSw()) {
      try {
        await downloadViaBlobFetch(customAvatarHref, fileName);
        setStatusMessage(t("submitModal.avatarDownloaded"));
      } catch {
        setStatusMessage(t("submitModal.avatarCopyFallback"));
      }
      return;
    }
    const link = document.createElement("a");
    link.href = customAvatarHref;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setStatusMessage(t("submitModal.avatarDownloaded"));
  };

  const handleCopyMarkdown = async () => {
    if (selectedRole === null) return;
    const markdown = buildRoleSubmissionMarkdown({
      role: selectedRole,
      includeRecommendedHarness,
      realWorldUsage,
      author,
    });
    const ok = await copyText(markdown);
    setStatusMessage(ok ? t("submitModal.markdownCopied") : t("submitModal.copyFailed"));
  };

  const handleOpenGitHub = async () => {
    saveRememberedAuthor(author);
    if (built.instructionsOmitted && selectedRole !== null) {
      const copied = await copyText(selectedRole.instructions.trim());
      setStatusMessage(
        copied ? t("submitModal.longCopiedAndOpened") : t("submitModal.longManualCopy"),
      );
    }
    window.open(built.url, "_blank", "noopener,noreferrer");
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("submitModal.title")}
      closeLabel={t("editor.close")}
      className={css.modal}
      contentClassName={css.modalContent}
      footer={
        <div className={css.footerGroup}>
          {selectedRole !== null && (
            <Button variant="outline" size="sm" onClick={() => void handleCopyMarkdown()}>
              {t("submitModal.copyMarkdown")}
            </Button>
          )}
          <div className={css.footerRight}>
            <Button variant="outline" size="sm" onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              data-role-submit-open=""
              onClick={() => void handleOpenGitHub()}
            >
              {t("submitModal.openGitHub")}
            </Button>
          </div>
        </div>
      }
    >
      <div className={css.body} data-role-submit-modal="">
        <p className={css.intro}>{t("submitModal.intro")}</p>

        <div className={css.section}>
          <div className={css.sectionLabel}>
            <span>{t("submitModal.pickLabel")}</span>
            <span className={css.sectionHint}>{t("submitModal.pickHint")}</span>
          </div>
          <div className={css.pickerGrid} role="radiogroup" aria-label={t("submitModal.pickLabel")}>
            {roles.map((role) => {
              const active = selectedSlug === role.slug;
              return (
                <button
                  key={role.slug}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={clsx(css.pickerItem, active && css.pickerItemActive)}
                  data-role-submit-choice={role.slug}
                  onClick={() => {
                    userChoseBlankRef.current = false;
                    setSelectedSlug(role.slug);
                    setStatusMessage(null);
                  }}
                >
                  <RoleAvatar
                    avatar={role.avatar}
                    accentColor={role.accentColor}
                    size={28}
                    shape="squircle"
                    fallback={<RoleBadgeGlyph size={14} />}
                  />
                  <span className={css.pickerCopy}>
                    <span className={css.pickerName}>{role.name}</span>
                    <span className={css.pickerSub}>@{role.slug}</span>
                  </span>
                </button>
              );
            })}
            <button
              type="button"
              role="radio"
              aria-checked={selectedSlug === null}
              className={clsx(css.pickerItem, selectedSlug === null && css.pickerItemActive)}
              data-role-submit-choice="blank"
              onClick={() => {
                userChoseBlankRef.current = true;
                setSelectedSlug(null);
                setStatusMessage(null);
              }}
            >
              <span className={css.pickerBlankIcon} aria-hidden="true">
                +
              </span>
              <span className={css.pickerCopy}>
                <span className={css.pickerName}>{t("submitModal.blankChoice")}</span>
                <span className={css.pickerSub}>{t("submitModal.blankChoiceHint")}</span>
              </span>
            </button>
          </div>
        </div>

        {selectedRole !== null && (
          <div className={css.summaryCard}>
            <div className={css.summaryHeader}>
              <RoleAvatar
                avatar={selectedRole.avatar}
                accentColor={selectedRole.accentColor}
                size={44}
                shape="squircle"
                fallback={<RoleBadgeGlyph size={20} />}
              />
              <div className={css.summaryCopy}>
                <div className={css.summaryTitleRow}>
                  <span className={css.summaryName}>{selectedRole.name}</span>
                  <span className={css.summarySlug}>@{selectedRole.slug}</span>
                </div>
                {selectedRole.description.trim().length > 0 && (
                  <p className={css.summaryDesc}>{selectedRole.description}</p>
                )}
                <div className={css.summaryMeta}>
                  <span className={css.metaPill}>
                    <span
                      className={css.accentDot}
                      style={{ background: ROLE_ACCENT_SWATCHES[selectedRole.accentColor] }}
                    />
                    <span>{t(`accent.${selectedRole.accentColor}`)}</span>
                  </span>
                  <span className={css.metaPill}>
                    {isCustomAvatar
                      ? t("submitModal.avatarCustomBadge")
                      : t("submitModal.avatarBuiltinBadge")}
                  </span>
                  <span className={css.metaPill}>
                    {t("submitModal.instructionsChars", {
                      count: String(selectedRole.instructions.trim().length),
                    })}
                  </span>
                </div>
              </div>
            </div>

            <Checkbox
              size="sm"
              checked={includeRecommendedHarness}
              className={css.checkboxRow}
              onChange={setIncludeRecommendedHarness}
              label={
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                  <RoleHarnessIcon harnessId={selectedRole.harnessId} size={13} />
                  <span>
                    {t("submitModal.includeHarness", {
                      harness: harnessLabelOf(selectedRole.harnessId),
                    })}
                  </span>
                </span>
              }
            />
          </div>
        )}

        {isCustomAvatar && selectedRole !== null && (
          <div className={css.customAvatarBox} data-role-submit-custom-avatar="">
            <div className={css.customAvatarInfo}>
              <RoleAvatar
                avatar={selectedRole.avatar}
                size={36}
                shape="squircle"
                fallback={<RoleBadgeGlyph size={16} />}
              />
              <div className={css.customAvatarText}>
                <span className={css.customAvatarTitle}>{t("submitModal.customAvatarTitle")}</span>
                <span className={css.customAvatarHint}>{t("submitModal.customAvatarHint")}</span>
              </div>
            </div>
            <div className={css.customAvatarActions}>
              <Button
                variant="outline"
                size="sm"
                disabled={copyingAvatar}
                onClick={() => void handleCopyAvatarImage()}
              >
                {t("submitModal.copyAvatar")}
              </Button>
              <Button variant="outline" size="sm" onClick={() => void handleDownloadAvatar()}>
                {t("submitModal.downloadAvatar")}
              </Button>
            </div>
          </div>
        )}

        <div className={css.field}>
          <label htmlFor={usageId} className={css.sectionLabel}>
            <span>{t("submitModal.usageLabel")}</span>
            <span className={css.sectionHint}>{t("submitModal.optionalHere")}</span>
          </label>
          <textarea
            id={usageId}
            className={css.textarea}
            rows={2}
            value={realWorldUsage}
            placeholder={t("submitModal.usagePlaceholder")}
            onChange={(event) => setRealWorldUsage(event.target.value)}
          />
        </div>

        <div className={css.field}>
          <label htmlFor={authorId} className={css.sectionLabel}>
            <span>{t("submitModal.authorLabel")}</span>
            <span className={css.sectionHint}>{t("submitModal.optionalHere")}</span>
          </label>
          <input
            id={authorId}
            type="text"
            className={css.input}
            value={author}
            placeholder={t("submitModal.authorPlaceholder")}
            onChange={(event) => setAuthor(event.target.value)}
          />
        </div>

        {built.instructionsOmitted && (
          <div className={css.longNote}>{t("submitModal.longInstructionsNotice")}</div>
        )}

        {statusMessage !== null && (
          <div role="status" className={css.statusToast}>
            {statusMessage}
          </div>
        )}
      </div>
    </Modal>
  );
}
