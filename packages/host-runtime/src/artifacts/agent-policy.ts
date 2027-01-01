import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ArtifactAgentPolicyApplyParams,
  ArtifactAgentPolicyApplyResult,
  ArtifactAgentPolicyEntry,
  ArtifactPolicyAgentId,
  ArtifactPolicyStatus,
} from "@codexhost/shared-contracts";

const POLICY_MARKER_START = "<!-- codexhost:artifacts-policy:start -->";
const POLICY_MARKER_END = "<!-- codexhost:artifacts-policy:end -->";

const MANAGED_POLICY_BODY = `# CodexHost 产物库（Artifacts）自动注册规则

- 仅在 CodexHost 托管会话中生效（已设置 \`CODEXHOST_CLI_PATH\` 与 \`CODEXHOST_RUNTIME_TOKEN\`）。
- 每当在工作区或 session 目录中生成独立交付物（报告/文档 \`.md\`/\`.pdf\`/\`.docx\`/\`.pptx\`、图表 \`.mmd\`/\`.svg\`/\`.excalidraw\`、网页 \`.html\`/\`.jsx\`/\`.tsx\`、结构化数据 \`.json\`/\`.csv\`/\`.xlsx\`/\`.yaml\`/\`.toml\`/\`.xml\`、图片 \`.png\`/\`.jpg\`/\`.webp\`），**必须**注册到 CodexHost Artifacts，并在回复中附上 \`[标题](codexhost://artifact/<id>)\` 链接：
  - 支持 \`--bind-workspace\` 的扩展名：执行 \`"$CODEXHOST_CLI_PATH" artifact create --title "<Title>" --file <relPath> --bind-workspace <relPath> --json\` 建立双向同步。
  - 若文件已绑定过产物，优先用 \`artifact update\` 更新版本（或保持同步），不要重复创建；开始前可先 \`artifact list\` 检查。
  - 不在 \`--bind-workspace\` 白名单内的格式：去掉 \`--bind-workspace\` 以自托管副本注册（用 \`--entry\` 指定兼容后缀），不改动原本地文件。
  - 若因缺少 \`projectPath\` 导致 \`--bind-workspace\` 返回 \`WORKSPACE_SYNC_FORBIDDEN_PATH\`，降级为不带 \`--bind-workspace\` 的自托管注册并简要说明。
- **严禁注册**：任何私钥、Token、密码、\`*-private.*\` 凭据文件、项目源码/配置文件（\`package.json\`、\`tsconfig.json\`、lockfile 等）及 \`work/\` 临时脚本。`;

const MARKED_POLICY_BLOCK = `${POLICY_MARKER_START}\n${MANAGED_POLICY_BODY}\n${POLICY_MARKER_END}`;

interface AgentPolicyTarget {
  readonly id: ArtifactPolicyAgentId;
  readonly displayName: string;
  readonly rootDir: string;
  readonly configPath: string;
  readonly mode: "dedicated_file" | "marked_section";
}

function resolveTargets(homeDir: string): readonly AgentPolicyTarget[] {
  return [
    {
      id: "antigravity",
      displayName: "Antigravity",
      rootDir: path.join(homeDir, ".gemini"),
      configPath: path.join(homeDir, ".gemini", "config", "rules", "codexhost-artifacts.md"),
      mode: "dedicated_file",
    },
    {
      id: "claude-code",
      displayName: "Claude Code",
      rootDir: path.join(homeDir, ".claude"),
      configPath: path.join(homeDir, ".claude", "CLAUDE.md"),
      mode: "marked_section",
    },
    {
      id: "codex",
      displayName: "Codex",
      rootDir: path.join(homeDir, ".codex"),
      configPath: path.join(homeDir, ".codex", "AGENTS.md"),
      mode: "marked_section",
    },
    {
      id: "hermes",
      displayName: "Hermes",
      rootDir: path.join(homeDir, ".hermes"),
      configPath: path.join(homeDir, ".hermes", "SOUL.md"),
      mode: "marked_section",
    },
  ];
}

function inspectTarget(target: AgentPolicyTarget): ArtifactAgentPolicyEntry {
  const detected = existsSync(target.rootDir);
  if (!detected) {
    return {
      id: target.id,
      displayName: target.displayName,
      configPath: target.configPath,
      detected: false,
      status: "not_installed",
    };
  }

  let status: ArtifactPolicyStatus = "unconfigured";
  if (existsSync(target.configPath)) {
    const content = readFileSync(target.configPath, "utf8");
    if (target.mode === "dedicated_file") {
      status = content.trim() === MANAGED_POLICY_BODY.trim() ? "enabled" : "outdated";
    } else {
      const startIdx = content.indexOf(POLICY_MARKER_START);
      const endIdx = content.indexOf(POLICY_MARKER_END);
      if (startIdx !== -1 && endIdx > startIdx) {
        const currentBlock = content.slice(startIdx, endIdx + POLICY_MARKER_END.length);
        status = currentBlock === MARKED_POLICY_BLOCK ? "enabled" : "outdated";
      } else if (content.includes("# CodexHost 产物库（Artifacts）自动注册规则")) {
        status = "enabled";
      }
    }
  }

  return {
    id: target.id,
    displayName: target.displayName,
    configPath: target.configPath,
    detected: true,
    status,
  };
}

function stripManagedBlock(content: string): string {
  const startIdx = content.indexOf(POLICY_MARKER_START);
  const endIdx = content.indexOf(POLICY_MARKER_END);
  if (startIdx === -1 || endIdx <= startIdx) return content;
  const before = content.slice(0, startIdx).replace(/\s+$/u, "");
  const after = content.slice(endIdx + POLICY_MARKER_END.length).replace(/^\s+/u, "");
  if (!before && !after) return "";
  if (!after) return `${before}\n`;
  if (!before) return `${after}\n`;
  return `${before}\n\n${after}\n`;
}

function enableTarget(target: AgentPolicyTarget): "enabled" | "updated" | "unchanged" {
  const currentStatus = inspectTarget(target).status;
  if (currentStatus === "enabled") return "unchanged";

  mkdirSync(path.dirname(target.configPath), { recursive: true });

  if (target.mode === "dedicated_file") {
    writeFileSync(target.configPath, `${MANAGED_POLICY_BODY}\n`, { encoding: "utf8", mode: 0o600 });
    return currentStatus === "outdated" ? "updated" : "enabled";
  }

  const existing = existsSync(target.configPath) ? readFileSync(target.configPath, "utf8") : "";
  const cleaned = stripManagedBlock(existing).trimEnd();
  const nextContent = cleaned
    ? `${cleaned}\n\n${MARKED_POLICY_BLOCK}\n`
    : `${MARKED_POLICY_BLOCK}\n`;
  writeFileSync(target.configPath, nextContent, "utf8");
  return currentStatus === "outdated" ? "updated" : "enabled";
}

function disableTarget(target: AgentPolicyTarget): "disabled" | "unchanged" {
  if (!existsSync(target.configPath)) return "unchanged";
  if (target.mode === "dedicated_file") {
    rmSync(target.configPath, { force: true });
    return "disabled";
  }
  const existing = readFileSync(target.configPath, "utf8");
  const stripped = stripManagedBlock(existing);
  if (stripped === existing) return "unchanged";
  writeFileSync(target.configPath, stripped, "utf8");
  return "disabled";
}

/** Scan local agent harnesses (Antigravity, Claude Code, Codex, Hermes) for artifact auto-bind policy state. */
export function scanAgentPolicies(homeDir = os.homedir()): {
  readonly agents: ArtifactAgentPolicyEntry[];
} {
  return {
    agents: resolveTargets(homeDir).map(inspectTarget),
  };
}

/** Apply or remove the CodexHost Artifacts auto-bind policy for user-confirmed agents. */
export function applyAgentPolicies(
  input: ArtifactAgentPolicyApplyParams,
  homeDir = os.homedir(),
): ArtifactAgentPolicyApplyResult {
  const targets = resolveTargets(homeDir);
  const enableSet = new Set(input.enableAgentIds);
  const disableSet = new Set(input.disableAgentIds ?? []);
  const updated: ArtifactAgentPolicyApplyResult["updated"] = [];

  for (const target of targets) {
    if (!existsSync(target.rootDir)) continue;
    if (disableSet.has(target.id)) {
      updated.push({
        id: target.id,
        action: disableTarget(target),
        configPath: target.configPath,
      });
    } else if (enableSet.has(target.id)) {
      updated.push({
        id: target.id,
        action: enableTarget(target),
        configPath: target.configPath,
      });
    }
  }

  return {
    updated,
    agents: targets.map(inspectTarget),
  };
}
