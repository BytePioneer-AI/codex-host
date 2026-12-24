import type { HarnessLocalizations } from "@codexhost/shared-contracts";

// Native ACP labels/descriptions may be customized. Translate only wording this
// Adapter knows; never infer semantics from a familiar ID with unknown wording.
const labels: Readonly<Record<string, { zh: string; es: string }>> = {
  "Always Ask": { zh: "始终询问", es: "Preguntar siempre" },
  "Accept Edits": { zh: "接受编辑", es: "Aceptar ediciones" },
  Plan: { zh: "规划模式", es: "Planificación" },
  Auto: { zh: "自动", es: "Automático" },
  "Auto mode": { zh: "自动模式", es: "Modo automático" },
  "Don't Ask": { zh: "不询问", es: "No preguntar" },
  "Bypass Permissions": { zh: "绕过权限", es: "Omitir controles de permisos" },
  "Full Access": { zh: "完全访问", es: "Acceso total" },
  Delegate: { zh: "由父会话管理", es: "Gestionado por la sesión principal" },
  Default: { zh: "默认", es: "Predeterminado" },
};
const descriptions: Readonly<Record<string, { zh: string; es: string }>> = {
  "Prompts for permission on first use of each tool": {
    zh: "首次使用每种工具时请求权限。",
    es: "Pide permiso la primera vez que se usa cada herramienta.",
  },
  "Automatically accepts file edit permissions for the session": {
    zh: "自动接受本会话中的文件编辑权限。",
    es: "Permite automáticamente la edición de archivos durante esta sesión.",
  },
  "Agent can analyze but not modify files or execute commands": {
    zh: "Agent 可以分析，但不能修改文件或执行命令。",
    es: "El agente puede analizar, pero no modificar archivos ni ejecutar comandos.",
  },
  "An AI classifier reviews actions that would normally prompt: safe ones are auto-approved, risky ones are denied. If the classifier is unavailable, the action falls back to a prompt (or is denied when prompts cannot be shown)":
    {
      zh: "由 AI 分类器评估原本需要询问的操作：安全操作自动批准，风险操作拒绝。分类器不可用时改为询问；无法显示询问时拒绝。",
      es: "Un clasificador de IA evalúa las acciones que normalmente requieren permiso. Aprueba las seguras y rechaza las riesgosas. Si no está disponible, se pide confirmación o se rechaza la acción si no se puede preguntar.",
    },
  "Does not show permission prompts; pre-approved and safe read-only actions run, everything else that would prompt is denied":
    {
      zh: "不显示权限询问；已获批准和安全的只读操作可以执行，其余原本需要询问的操作会被拒绝。",
      es: "No muestra solicitudes de permiso. Solo permite las acciones ya autorizadas y las de solo lectura que sean seguras. Rechaza las demás acciones que requieran permiso.",
    },
  "Skips all permission prompts": {
    zh: "跳过常规权限询问。",
    es: "Omite todas las solicitudes de permiso.",
  },
  "Skips ALL permission checks including dangerous commands for all agents": {
    zh: "为所有 Agent 跳过全部权限检查，包括危险命令。",
    es: "Omite TODOS los controles de permisos para todos los agentes, incluso para comandos peligrosos.",
  },
  "Permissions managed by parent session": {
    zh: "由父会话管理权限。",
    es: "La sesión principal administra los permisos.",
  },
};

export function permissionLocalizations(label: string, description: string): HarnessLocalizations {
  const localizedLabel = Object.hasOwn(labels, label) ? labels[label] : undefined;
  const localizedDescription = Object.hasOwn(descriptions, description)
    ? descriptions[description]
    : undefined;
  const entry = (language: "es" | "zh") => ({
    ...(localizedLabel ? { label: localizedLabel[language] } : {}),
    ...(localizedDescription ? { description: localizedDescription[language] } : {}),
  });
  return { "zh-CN": entry("zh"), es: entry("es") };
}
