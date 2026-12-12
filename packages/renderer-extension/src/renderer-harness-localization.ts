import {
  localizeHarnessPresentation,
  type HarnessCommandDescriptor,
  type HarnessPermissionMode,
  type ThreadHandoffReturnErrorCode,
  type HandoffReturnIssue,
} from "@codexhost/shared-contracts";

import type { RendererSettingsLocale } from "./settings/localization.js";

export interface RendererHarnessMessages {
  readonly commands: string;
  readonly harnessCommands: string;
  readonly commandsUnavailable: string;
  readonly commandRequiresConversation: string;
  readonly commandMenuHint: string;
  readonly textArgument: string;
  readonly permissionMode: string;
  readonly permissions: string;
  readonly loadingPermissions: string;
  readonly selecting: string;
  readonly permissionsUnavailable: string;
  readonly permissionModeFixedAtCreate: string;
  readonly codexUsageGateUnavailable: string;
  readonly modelMenuTitle: string;
  readonly thinkingMenuTitle: string;
  readonly refreshModels: string;
  readonly modelSelectionRejected: string;
  readonly thinkingSelectionRejected: string;
  readonly handoffAction: string;
  readonly handoffTitle: string;
  readonly handoffTargetHarnessLabel: string;
  readonly handoffTargetModelLabel: string;
  readonly handoffDefaultModelOption: string;
  readonly handoffTargetThinkingLabel: string;
  readonly handoffDefaultThinkingOption: string;
  readonly handoffLoadingModels: string;
  readonly handoffConfirm: string;
  readonly handoffSubmitting: string;
  readonly handoffCancel: string;
  readonly handoffOpenSourceThread: string;
  readonly handoffPreviewLabel: string;
  readonly handoffFailed: string;
  readonly handbackTitle: string;
  readonly handbackAction: string;
  readonly handbackConfirm: string;
  readonly handbackOpen: string;
  readonly handbackUntitled: string;
  readonly handbackLoading: string;
  readonly handbackRetry: string;
  readonly handbackErrors: Readonly<Record<ThreadHandoffReturnErrorCode | "unknown", string>>;
  readonly handbackIssueReasons: Readonly<Record<HandoffReturnIssue, string>>;
  readonly handbackPublished: string;
  readonly handbackResume: string;
  readonly handbackDismiss: string;
  readonly handbackRebind: string;
  readonly handbackRebindWatches: string;
  readonly handbackWatchResult: (moved: number, inFlight: number, failed: number) => string;
  readonly handbackBanner: (title: string, agent: string) => string;
  readonly handbackSent: (title: string) => string;
  readonly handbackTurns: (included: number, omitted: number, legs?: number) => string;
}

const ENGLISH_HARNESS_MESSAGES: RendererHarnessMessages = Object.freeze({
  commands: "Commands",
  harnessCommands: "Harness commands",
  commandsUnavailable: "No Harness commands available yet",
  commandRequiresConversation: "Start a conversation before running this command",
  commandMenuHint: "Type # for commands, skills and agents",
  textArgument: "Text",
  permissionMode: "Permission mode",
  permissions: "Permissions",
  loadingPermissions: "Loading permissions...",
  selecting: "Selecting...",
  permissionsUnavailable: "Permissions unavailable",
  permissionModeFixedAtCreate:
    "This Permission Mode is fixed when the Session is created. Start a new Thread to change it.",
  codexUsageGateUnavailable:
    "Could not separate this Harness from the Codex usage limit in this Desktop version. Codex usage limits still apply to sending.",
  modelMenuTitle: "Model",
  thinkingMenuTitle: "Thinking",
  refreshModels: "Refresh models",
  modelSelectionRejected: "Couldn't switch Model",
  thinkingSelectionRejected: "Couldn't switch Thinking option",
  handoffAction: "Handoff context",
  handoffTitle: "Context handoff",
  handoffTargetHarnessLabel: "Target Harness",
  handoffTargetModelLabel: "Model (optional)",
  handoffDefaultModelOption: "Default model",
  handoffTargetThinkingLabel: "Thinking (optional)",
  handoffDefaultThinkingOption: "Default thinking",
  handoffLoadingModels: "Loading models…",
  handoffConfirm: "Handoff",
  handoffSubmitting: "Handing off…",
  handoffCancel: "Cancel",
  handoffOpenSourceThread: "Open source thread",
  handoffPreviewLabel: "Context preview",
  handoffFailed: "Context handoff failed",
  handbackTitle: "Context returned",
  handbackAction: "Return to this conversation",
  handbackConfirm: "Confirm return",
  handbackOpen: "Open",
  handbackUntitled: "Untitled conversation",
  handbackLoading: "Loading preview…",
  handbackRetry: "Retry",
  handbackErrors: {
    CONFLICT: "The conversation changed. Refresh the preview before confirming.",
    THREAD_BUSY: "The conversation is busy. Try again shortly.",
    RUNTIME_UNREACHABLE:
      "The data needed for handback is temporarily unavailable. Try again shortly.",
    THREAD_NOT_FOUND: "A conversation could not be found. Reopen the conversation.",
    INVALID_ARGUMENT:
      "The current conversation or selected range cannot be handed back. Refresh the preview.",
    UNSUPPORTED: "This Host or agent does not support this handback.",
    unknown: "Unable to confirm the handback status. Try again.",
  },
  handbackRebind: "Restore group member seats",
  handbackRebindWatches: "Also move running child-task notifications here",
  handbackWatchResult: (moved: number, inFlight: number, failed: number) =>
    `Notifications moved: ${moved} · In flight: ${inFlight} · Failed: ${failed}`,
  handbackPublished:
    "The context was handed back. Notification or group updates are still pending.",
  handbackResume: "Finish handback",
  handbackDismiss: "Dismiss",
  handbackIssueReasons: {
    inFlight: "Delivery has started. The source conversation is still the recipient.",
    watchConflict: "This subscription conflicts with one on the target conversation.",
    watchUnknown: "The Host could not confirm whether this notification moved.",
    watchFailed:
      "This notification could not be moved. Check the source conversation’s subscriptions.",
    seatFailed: "This seat could not be restored. Check the group members.",
    seatRemote:
      "This seat belongs to a remote member. Restore it manually on the group’s coordinating Host.",
    seatChanged: "The group members or seat binding changed. Check the current seats.",
    roomMissing: "This group no longer exists.",
    alreadyMember: "The target conversation already holds another seat in this group.",
  },
  handbackBanner: (title: string, agent: string) =>
    `This work was handed off to “${title}”${agent ? ` (${agent})` : ""}`,
  handbackSent: (title: string) => `Returned to “${title}”`,
  handbackTurns: (included: number, omitted: number, legs?: number) =>
    [
      legs === undefined ? "" : `${legs} ${legs === 1 ? "leg" : "legs"}`,
      `${included} ${included === 1 ? "turn" : "turns"}`,
      omitted ? `${omitted} omitted` : "",
    ]
      .filter(Boolean)
      .join(" · "),
});

const CHINESE_HARNESS_MESSAGES: RendererHarnessMessages = Object.freeze({
  commands: "命令",
  harnessCommands: "Harness 命令",
  commandsUnavailable: "暂无可用的 Harness 命令",
  commandRequiresConversation: "请先开始对话，再执行此命令",
  commandMenuHint: "输入 # 打开命令、技能和 Agent",
  textArgument: "文本",
  permissionMode: "权限模式",
  permissions: "权限",
  loadingPermissions: "正在加载权限...",
  selecting: "正在选择...",
  permissionsUnavailable: "权限不可用",
  permissionModeFixedAtCreate: "此权限模式在会话创建时确定，如需更改请新建会话",
  codexUsageGateUnavailable:
    "当前 Desktop 版本无法将此 Harness 与 Codex 额度限制分离，发送仍受 Codex 额度限制",
  modelMenuTitle: "模型",
  thinkingMenuTitle: "思考强度",
  refreshModels: "刷新模型列表",
  modelSelectionRejected: "无法切换模型",
  thinkingSelectionRejected: "无法切换思考选项",
  handoffAction: "上下文交接",
  handoffTitle: "上下文交接",
  handoffTargetHarnessLabel: "目标 Harness",
  handoffTargetModelLabel: "模型（可选）",
  handoffDefaultModelOption: "默认模型",
  handoffTargetThinkingLabel: "思考档位（可选）",
  handoffDefaultThinkingOption: "默认思考档位",
  handoffLoadingModels: "正在加载模型…",
  handoffConfirm: "确认交接",
  handoffSubmitting: "正在交接…",
  handoffCancel: "取消",
  handoffOpenSourceThread: "跳回源会话",
  handoffPreviewLabel: "交接上下文预览",
  handoffFailed: "上下文交接失败",
  handbackTitle: "上下文交回",
  handbackAction: "交回此对话",
  handbackConfirm: "确认交回",
  handbackOpen: "打开",
  handbackUntitled: "未命名对话",
  handbackLoading: "正在读取预览…",
  handbackRetry: "重试",
  handbackErrors: {
    CONFLICT: "对话进展已变化，请重新读取预览后再确认。",
    THREAD_BUSY: "对话正在处理其他操作，请稍后重试。",
    RUNTIME_UNREACHABLE: "交回所需的数据暂时不可用，请稍后重试。",
    THREAD_NOT_FOUND: "找不到要交回的对话，请重新打开会话。",
    INVALID_ARGUMENT: "当前对话或所选范围无法交回，请重新查看预览。",
    UNSUPPORTED: "当前宿主或智能体不支持这项交回操作。",
    unknown: "暂时无法确认交回状态，请重试。",
  },
  handbackRebind: "同步换回群聊成员座位",
  handbackRebindWatches: "同时把仍在运行的子任务通知转给此对话",
  handbackWatchResult: (moved: number, inFlight: number, failed: number) =>
    `子任务通知已转移 ${moved} 项，投递中 ${inFlight} 项，失败 ${failed} 项。`,
  handbackPublished: "上下文已交回，通知或群聊更新尚未完成。",
  handbackResume: "继续收尾",
  handbackDismiss: "关闭",
  handbackIssueReasons: {
    inFlight: "通知已开始投递，收件人仍是来源对话。",
    watchConflict: "这项订阅与目标对话的订阅冲突。",
    watchUnknown: "宿主未能确认这项通知是否已转移。",
    watchFailed: "未能转移这项通知，请检查来源对话的订阅。",
    seatFailed: "未能换回这个席位，请核对群聊成员。",
    seatRemote: "这是远程成员的席位，请在该群聊的协调宿主上手动换回。",
    seatChanged: "群成员或席位绑定已变更，请核对当前席位。",
    roomMissing: "这个群聊已不存在。",
    alreadyMember: "目标对话已占用该群聊的另一个席位。",
  },
  handbackBanner: (title: string, agent: string) =>
    `这段工作已交接给「${title}」${agent ? `（${agent}）` : ""}`,
  handbackSent: (title: string) => `已交回「${title}」`,
  handbackTurns: (included: number, omitted: number, legs?: number) =>
    [legs === undefined ? "" : `${legs} 棒`, `${included} 轮`, omitted ? `省略 ${omitted} 轮` : ""]
      .filter(Boolean)
      .join(" · "),
});

export function rendererHarnessMessages(locale: RendererSettingsLocale): RendererHarnessMessages {
  return locale === "zh-CN" ? CHINESE_HARNESS_MESSAGES : ENGLISH_HARNESS_MESSAGES;
}

export function rendererHarnessCommandPresentation(
  command: HarnessCommandDescriptor,
  locale: RendererSettingsLocale,
): { label: string; description: string } {
  const presentation = localizeHarnessPresentation(command, locale);
  return { ...presentation, description: presentation.description ?? presentation.label };
}

export function rendererPermissionModePresentation(
  mode: HarnessPermissionMode,
  locale: RendererSettingsLocale,
): { label: string; description: string | undefined } {
  return localizeHarnessPresentation(mode, locale);
}

/** Workspace commands can require a running native Session. */
export function rendererLiveCommandsPendingNotice(
  locale: RendererSettingsLocale,
  harnessLabel: string,
): string {
  const harness = harnessLabel.replace(/\s*[(（][^)）]*[)）]\s*$/u, "").trim() || harnessLabel;
  return locale === "zh-CN"
    ? `发送一条消息后，会加载 ${harness} 在当前项目的全部命令`
    : `Send a message to load all ${harness} commands for this project`;
}

export function formatRendererHandoffTurnsSummary(
  locale: RendererSettingsLocale,
  input: {
    includedCount: number;
    totalTurns: number;
    omittedTurns: number;
    boundaryTurnNumber: number;
  },
): string {
  if (locale === "zh-CN") {
    if (input.omittedTurns > 0) {
      return `已携带 ${input.includedCount} / ${input.totalTurns} 轮上下文（已省略 ${input.omittedTurns} 轮，截至第 ${input.boundaryTurnNumber} 轮）`;
    }
    if (input.boundaryTurnNumber < input.totalTurns) {
      return `已携带前 ${input.boundaryTurnNumber} / ${input.totalTurns} 轮上下文`;
    }
    return `已携带全部 ${input.totalTurns} 轮上下文`;
  }
  if (input.omittedTurns > 0) {
    return `Carried ${input.includedCount} of ${input.totalTurns} turns (${input.omittedTurns} omitted, up to turn ${input.boundaryTurnNumber})`;
  }
  if (input.boundaryTurnNumber < input.totalTurns) {
    return `Carried first ${input.boundaryTurnNumber} of ${input.totalTurns} turns`;
  }
  return `Carried all ${input.totalTurns} turns`;
}
