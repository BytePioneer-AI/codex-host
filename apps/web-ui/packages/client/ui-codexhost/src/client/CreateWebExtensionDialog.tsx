/** Guided modal for creating and publishing a unified codexhost plugin. */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  Button,
  IconCheckOutlineRegular,
  IconCopyOutlineRegular,
  IconRightUpOutlineRegular,
  Modal,
  SettingsGroup,
  SettingsRow,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { copyTextToClipboard, type ExtensionLocale } from "./web-extensions-helpers.ts";
import css from "./CreateWebExtensionDialog.module.css";

const EXTENSION_DOCS_URL =
  "https://github.com/BytePioneer-AI/codex-host/blob/main/.agents/skills/codexhost-add-desktop-extension/SKILL.md";
const MARKETPLACE_SUBMIT_URL =
  "https://github.com/BytePioneer-AI/codexhost-extensions-registry/issues/new/choose";

type CreateExtensionCopyKey =
  | "extensions.close"
  | "extensions.create.title"
  | "extensions.create.step1"
  | "extensions.create.step2"
  | "extensions.create.step3"
  | "extensions.create.promptLabel"
  | "extensions.create.promptTemplate"
  | "extensions.create.copy"
  | "extensions.create.copied"
  | "extensions.create.copiedHint"
  | "extensions.create.copyFailed"
  | "extensions.create.docs"
  | "extensions.create.submit";

const CREATE_EXTENSION_COPY: Record<ExtensionLocale, Record<CreateExtensionCopyKey, string>> = {
  en: {
    "extensions.close": "Close",
    "extensions.create.title": "Create a codexhost plugin",
    "extensions.create.step1":
      "Copy the prompt below, replace the idea placeholder, and send it to your AI assistant.",
    "extensions.create.step2":
      "Package the generated plugin as a .zip (or import its local folder) via “Import plugin” to test.",
    "extensions.create.step3":
      "Publish a public GitHub repository or Release .zip and submit your plugin to the official Marketplace.",
    "extensions.create.promptLabel": "Prompt for your AI assistant",
    "extensions.create.promptTemplate": [
      "Please read the codexhost plugin authoring guide:",
      "https://raw.githubusercontent.com/BytePioneer-AI/codex-host/main/.agents/skills/codexhost-add-desktop-extension/SKILL.md",
      "",
      "Build a codexhost plugin (manifestVersion: 2) for me with this goal:",
      "[Describe what you want the plugin to do, e.g. a standalone page with a floating timer widget]",
      "",
      "Requirements:",
      "1. Provide manifest.json (manifestVersion: 2) with bilingual (en & zh-CN) name, description, Markdown details, categories, and optional settingsSchema (omit if no settings form is needed), icon, and screenshots.",
      "2. Use page for a standalone view and widget for a main-window widget. Each uses one .mjs entry exporting mount(root, api) on both Desktop and Web, with optional CSS, --cx-page-* theme tokens, and relative .mjs imports (e.g. ../shared/timer.mjs). For widgets, set pointer-events: auto only on interactive surfaces. Add desktop, web (supports dom/session/threads/navigate/harnesses/tabIcon), or backend (supports ctx.activity/harnesses/windows) only when needed.",
      "3. Package a .zip with manifest.json at the root. Explain how to test via local folder or .zip import in Desktop Settings → Plugins or Web’s Plugins workspace, and how to publish a GitHub Release with the .zip asset and Release Notes. In Web, enabled pages open from the tabs at the top of the Plugins workspace.",
    ].join("\n"),
    "extensions.create.copy": "Copy prompt",
    "extensions.create.copied": "Copied",
    "extensions.create.copiedHint": "Copied — paste this prompt into your AI assistant.",
    "extensions.create.copyFailed": "Could not copy prompt.",
    "extensions.create.docs": "Plugin spec",
    "extensions.create.submit": "Submit to Marketplace",
  },
  "zh-CN": {
    "extensions.close": "关闭",
    "extensions.create.title": "制作 codexhost 插件",
    "extensions.create.step1": "复制下方提示词，把【】里的需求换成你的想法，直接发给你的 AI。",
    "extensions.create.step2":
      "打包成 .zip（或直接选择本地目录），点击「导入插件」在本地测试效果。",
    "extensions.create.step3": "发布公开的 GitHub 仓库或 Release .zip，再投稿到官方插件市场。",
    "extensions.create.promptLabel": "发给 AI 的提示词（可直接编辑后复制）",
    "extensions.create.promptTemplate": [
      "请先阅读 codexhost 插件开发规范：",
      "https://raw.githubusercontent.com/BytePioneer-AI/codex-host/main/.agents/skills/codexhost-add-desktop-extension/SKILL.md",
      "",
      "帮我开发一个 codexhost 插件（manifestVersion: 2），需求如下：",
      "【在这里描述你想做的插件功能，例如：带悬浮计时挂件的独立页面】",
      "",
      "要求：",
      "1. 提供根级 manifest.json（manifestVersion: 2），补齐中英文 name、description、Markdown 格式 details、categories，以及可选的 settingsSchema（无需设置表单时省略）、icon 和 screenshots；",
      "2. 独立页面用 page，主页面挂件用 widget。各入口用同一份 .mjs 在 Desktop 和 Web 运行，导出 mount(root, api)，支持可选 CSS、--cx-page-* 主题变量和相对 .mjs 导入（如 ../shared/timer.mjs）。挂件只在交互区域使用 pointer-events: auto。按需声明 desktop、web（支持 dom/session/threads/navigate/harnesses/tabIcon）或 backend（支持 ctx.activity/harnesses/windows）；",
      "3. 打包为 .zip（manifest.json 位于包根），说明如何在 Desktop「设置 → 插件」或 Web「插件」工作区通过本地目录或 .zip 导入并启用，以及如何发布附带 .zip 资产与更新说明的 GitHub Release。在 Web 中，可从插件工作区顶部的切页栏打开已启用的独立页面。",
    ].join("\n"),
    "extensions.create.copy": "复制提示词",
    "extensions.create.copied": "已复制",
    "extensions.create.copiedHint": "已复制提示词，可直接粘贴发给你的 AI。",
    "extensions.create.copyFailed": "复制失败。",
    "extensions.create.docs": "开发规范",
    "extensions.create.submit": "投稿到官方市场",
  },
};

interface Props {
  open: boolean;
  onClose: () => void;
  contentLocale: ExtensionLocale;
}

export function CreateWebExtensionDialog({ open, onClose, contentLocale }: Props): ReactNode {
  const dict = CREATE_EXTENSION_COPY[contentLocale];
  const copy = (key: CreateExtensionCopyKey): string => dict[key];
  const defaultPrompt = copy("extensions.create.promptTemplate");
  const [prompt, setPrompt] = useState(defaultPrompt);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const promptId = useId();
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setPrompt(defaultPrompt);
  }, [defaultPrompt]);

  useEffect(() => {
    if (!open) {
      setCopyState("idle");
      if (resetTimerRef.current !== null) clearTimeout(resetTimerRef.current);
    }
    return () => {
      if (resetTimerRef.current !== null) clearTimeout(resetTimerRef.current);
    };
  }, [open]);

  const handleCopy = () => {
    void copyTextToClipboard(prompt).then(
      () => {
        setCopyState("copied");
        if (resetTimerRef.current !== null) clearTimeout(resetTimerRef.current);
        resetTimerRef.current = setTimeout(() => setCopyState("idle"), 2_000);
      },
      () => {
        setCopyState("failed");
      },
    );
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={copy("extensions.create.title")}
      closeLabel={copy("extensions.close")}
      className={css.dialog}
      contentClassName={css.content}
      footer={
        <div className={css.footer}>
          <div className={css.links}>
            <a
              className={css.link}
              href={EXTENSION_DOCS_URL}
              target="_blank"
              rel="noopener noreferrer"
            >
              <span>{copy("extensions.create.docs")}</span>
              <IconRightUpOutlineRegular size={12} />
            </a>
            <a
              className={css.link}
              href={MARKETPLACE_SUBMIT_URL}
              target="_blank"
              rel="noopener noreferrer"
            >
              <span>{copy("extensions.create.submit")}</span>
              <IconRightUpOutlineRegular size={12} />
            </a>
          </div>
          <Button
            variant="primary"
            icon={
              copyState === "copied" ? (
                <IconCheckOutlineRegular size={14} />
              ) : (
                <IconCopyOutlineRegular size={14} />
              )
            }
            onClick={handleCopy}
          >
            {copy(copyState === "copied" ? "extensions.create.copied" : "extensions.create.copy")}
          </Button>
        </div>
      }
    >
      <div className={css.body}>
        <ol className={css.steps}>
          <li>{copy("extensions.create.step1")}</li>
          <li>{copy("extensions.create.step2")}</li>
          <li>{copy("extensions.create.step3")}</li>
        </ol>

        <SettingsGroup aria-label={copy("extensions.create.promptLabel")}>
          <SettingsRow
            layout="vertical"
            title={
              <label htmlFor={promptId} className={css.label}>
                {copy("extensions.create.promptLabel")}
              </label>
            }
          >
            <textarea
              id={promptId}
              className={css.textarea}
              rows={10}
              spellCheck={false}
              value={prompt}
              onChange={(event) => setPrompt(event.currentTarget.value)}
            />
            {copyState === "copied" && (
              <p className={css.status} data-tone="success" role="status">
                {copy("extensions.create.copiedHint")}
              </p>
            )}
            {copyState === "failed" && (
              <p className={css.status} data-tone="danger" role="alert">
                {copy("extensions.create.copyFailed")}
              </p>
            )}
          </SettingsRow>
        </SettingsGroup>
      </div>
    </Modal>
  );
}
