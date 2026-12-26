/** Resolve and render a Harness icon from a collaborative `agentLabel`, with a quiet linear fallback. */
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  harnessIconSources,
  harnessIconSourcesVersion,
  IconApiOutlineRegular,
  RemotePluginIcon,
  subscribeHarnessIconSources,
} from "@deepseek-ai/dsh-client-ui-primitives";

const HARNESS_LABEL_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ["antigravity", "antigravity"],
  ["antigravitycli", "antigravity"],
  ["googleantigravity", "antigravity"],
  ["agy", "antigravity"],
  ["codex", "codex"],
  ["openaicodex", "codex"],
  ["codexcli", "codex"],
  ["claude", "claude-code"],
  ["claudecode", "claude-code"],
  ["gemini", "gemini"],
  ["geminicli", "gemini"],
  ["opencode", "opencode"],
  ["pi", "pi"],
  ["omp", "omp"],
  ["ohmypi", "omp"],
  ["qwen", "qwen-code"],
  ["qwencode", "qwen-code"],
  ["deepseek", "deepseek-harness"],
  ["deepseekharness", "deepseek-harness"],
  ["kimi", "kimi-code"],
  ["kimicode", "kimi-code"],
  ["minimax", "minimax-code"],
  ["minimaxcode", "minimax-code"],
  ["grok", "grok"],
  ["hermes", "hermes"],
  ["devin", "devin"],
  ["doubao", "doubao"],
  ["豆包", "doubao"],
  ["copilot", "copilot"],
  ["githubcopilot", "copilot"],
  ["kiro", "kiro-cli"],
  ["kirocli", "kiro-cli"],
  ["codebuddy", "codebuddy"],
  ["workbuddy", "workbuddy"],
  ["workbuddycn", "workbuddy-cn"],
  ["qoder", "qoder"],
  ["qodercn", "qoder-cn"],
  ["commandcode", "command-code"],
  ["zcode", "zcode"],
];

const HARNESS_ALIAS_MAP = new Map<string, string>(HARNESS_LABEL_ALIASES);

/** Normalize an `agentLabel` to a registered Harness ID when it matches a known Harness name. */
export function resolveHarnessIdFromAgentLabel(agentLabel: string | undefined): string | undefined {
  if (!agentLabel) return undefined;
  const trimmed = agentLabel.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.toLowerCase().replace(/[\s._-]+/gu, "");
  const exact = HARNESS_ALIAS_MAP.get(normalized);
  if (exact) return exact;
  for (const [alias, harnessId] of HARNESS_LABEL_ALIASES) {
    if (alias.length >= 4 && normalized.startsWith(alias)) {
      return harnessId;
    }
  }
  return undefined;
}

function NativeCodexIcon({
  src,
  size,
  className,
  fallback,
}: {
  readonly src: string;
  readonly size: number;
  readonly className?: string | undefined;
  readonly fallback: ReactNode;
}): ReactNode {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [src]);
  if (!src || failed) return fallback;
  return (
    <img
      src={src}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={className}
      data-native-codex-icon=""
      style={{ flex: "none", display: "block", objectFit: "contain" }}
      onError={() => {
        setFailed(true);
      }}
    />
  );
}

export interface AgentHarnessIconProps {
  readonly agentLabel?: string | undefined;
  readonly size?: number;
  readonly className?: string | undefined;
  readonly fallbackClassName?: string | undefined;
}

/**
 * Renders the driving Harness's registered icon via `harnessIconSources` / `RemotePluginIcon`,
 * gracefully falling back to a calm monochrome terminal glyph for custom Role or generic labels.
 */
export function AgentHarnessIcon({
  agentLabel,
  size = 17,
  className,
  fallbackClassName,
}: AgentHarnessIconProps): ReactNode {
  useSyncExternalStore(
    subscribeHarnessIconSources,
    harnessIconSourcesVersion,
    harnessIconSourcesVersion,
  );
  const fallback = (
    <IconApiOutlineRegular
      size={Math.max(14, size - 2)}
      className={fallbackClassName ?? className}
    />
  );
  const harnessId = resolveHarnessIdFromAgentLabel(agentLabel);
  if (!harnessId) return fallback;
  const icon = harnessIconSources(harnessId);
  if (!icon.src) return fallback;
  if (harnessId === "codex") {
    return <NativeCodexIcon src={icon.src} size={size} className={className} fallback={fallback} />;
  }
  return (
    <RemotePluginIcon
      id={harnessId}
      src={icon.src}
      presentationUrl={icon.presentationUrl}
      {...(icon.presentation === undefined ? {} : { presentation: icon.presentation })}
      size={size}
      {...(className === undefined ? {} : { className })}
      fallback={fallback}
    />
  );
}
