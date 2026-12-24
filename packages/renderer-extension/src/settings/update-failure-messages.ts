import type { UpdateStatus } from "@codexhost/shared-contracts";

import type { RendererSettingsMessages } from "./localization.js";

/**
 * Chinese text for the codexhost update failures a person can act on. The Updater and the
 * update manager report them in English because they have no locale.
 *
 * Each key is the fixed beginning of the English message; details such as paths and exit
 * statuses may follow it. `tools/update-failure-messages.test.mjs` checks that every key still
 * appears in the code that produces it, so rewording a message there cannot silently drop its
 * translation. Unlisted failures fall back to the generic failure text.
 */
export const UPDATE_FAILURE_CHINESE: Readonly<Record<string, string>> = Object.freeze({
  // Before anything stops.
  "Another update operation is already active": "另一项更新正在进行，请等它完成后重试。",
  "The selected update is no longer the current GitHub Release":
    "所选版本已不是 GitHub 上的最新版本，请刷新后重试。",
  "update artifact SHA-256 mismatch": "下载的更新文件校验失败，未进行安装。",
  "Background Updater did not confirm handoff before the startup timeout":
    "后台更新程序未能按时接手更新，未进行安装。",
  "Background Updater exited before completing handoff":
    "后台更新程序在接手更新前退出，未进行安装。",
  "active update lock was not transferred to the Updater before timeout":
    "更新交接超时，未进行安装。",
  "npm registry does not have codexhost":
    "你使用的 npm 源还没有同步这个版本，未进行安装，请稍后再试。",
  "npm could not download the update": "npm 无法下载更新，未进行安装，请检查网络后重试。",
  "Could not identify the global npm installation": "无法识别全局 npm 安装位置，未进行安装。",
  "npm uses a different global installation than":
    "当前 npm 的全局目录不是 codexhost 的安装位置，无法自动更新。请用安装 codexhost 的那个 npm 手动更新。",
  "Launcher did not exit before the update timeout": "应用未能按时退出，未进行安装。",
  "Launcher exited before the background Updater started":
    "应用在后台更新程序启动前已退出，未进行安装。",
  "macOS application is running from App Translocation":
    "当前应用正从系统临时隔离目录运行，无法自动更新。请将 codexhost.app 移至「应用程序」目录后重新打开再试。",
  "macOS application directory is not writable":
    "应用所在目录没有写入权限，未进行安装。请确认当前账号可写入「应用程序」目录，或手动下载安装包替换。",
  "macOS application bundle is not writable":
    "当前应用文件没有修改权限，未进行安装。请确认应用归当前账号所有，或手动下载安装包替换。",
  "pre-update service shutdown failed": "更新前停止 codexhost 服务失败，未进行安装。",
  "pre-update service shutdown timed out": "更新前停止 codexhost 服务超时，未进行安装。",
  // While installing.
  "Background Updater stopped unexpectedly during": "后台更新程序意外中止，请查看更新日志后重试。",
  "npm update failed with": "npm 安装失败，请检查网络和全局 npm 目录的写入权限。",
  "npm update did not replace the platform package at":
    "npm 安装已完成，但重启要用的平台包没有被替换为新版本。",
  "installed distribution metadata does not match": "安装后的版本与目标版本不一致。",
  // While restarting.
  "codexhost restart exited with": "新版本已安装，但重新启动 codexhost 失败。",
  "codexhost services did not become ready after restart":
    "新版本已安装，但服务未能在 2 分钟内以新版本就绪。",
  "another installation owns the running services": "正在运行的服务属于另一份 codexhost 安装。",
  "another installation owns the running Desktop": "正在运行的 Desktop 属于另一份 codexhost 安装。",
});

const UPDATE_FAILURE_SPANISH: Readonly<Record<string, string>> = Object.freeze({
  // Before anything stops.
  "Another update operation is already active": "Ya hay otra operación de actualización en curso",
  "The selected update is no longer the current GitHub Release":
    "La actualización seleccionada ya no es la versión actual de GitHub Release",
  "update artifact SHA-256 mismatch": "el SHA-256 del artefacto de actualización no coincide",
  "Background Updater did not confirm handoff before the startup timeout":
    "El actualizador en segundo plano no confirmó el traspaso antes de agotarse el tiempo de espera de inicio",
  "Background Updater exited before completing handoff":
    "El actualizador en segundo plano se cerró antes de completar el traspaso",
  "active update lock was not transferred to the Updater before timeout":
    "el bloqueo de actualización activa no se transfirió al actualizador antes de agotarse el tiempo de espera",
  "npm registry does not have codexhost": "el registro de npm no tiene codexhost",
  "npm could not download the update": "npm no pudo descargar la actualización",
  "Could not identify the global npm installation":
    "No se pudo identificar la instalación global de npm",
  "npm uses a different global installation than":
    "npm usa una instalación global distinta de la de codexhost.",
  "Launcher did not exit before the update timeout":
    "El iniciador no se cerró antes de agotarse el tiempo de espera de actualización",
  "Launcher exited before the background Updater started":
    "El iniciador se cerró antes de que se iniciara el actualizador en segundo plano",
  "macOS application is running from App Translocation":
    "la aplicación de macOS se está ejecutando desde App Translocation",
  "macOS application directory is not writable":
    "el directorio de la aplicación de macOS no tiene permisos de escritura",
  "macOS application bundle is not writable":
    "el paquete de la aplicación de macOS no tiene permisos de escritura",
  "pre-update service shutdown failed": "falló el cierre del servicio previo a la actualización",
  "pre-update service shutdown timed out":
    "se agotó el tiempo de espera del cierre del servicio previo a la actualización",
  // While installing.
  "Background Updater stopped unexpectedly during":
    "El actualizador en segundo plano se detuvo durante la instalación.",
  "npm update failed with": "No se pudo completar la actualización de npm.",
  "npm update did not replace the platform package at":
    "La actualización de npm no reemplazó el paquete de la plataforma.",
  "installed distribution metadata does not match":
    "los metadatos de la distribución instalada no coinciden",
  // While restarting.
  "codexhost restart exited with": "No se pudo reiniciar codexhost.",
  "codexhost services did not become ready after restart":
    "los servicios de codexhost no estuvieron listos después del reinicio",
  "another installation owns the running services":
    "otra instalación controla los servicios en ejecución",
  "another installation owns the running Desktop":
    "otra instalación controla el Desktop en ejecución",
});

type UpdateFailure = Pick<UpdateStatus, "error" | "rollback" | "serviceRecovery">;

// Old Updaters only recorded the outcome in the diagnostic string.
const EXPLICIT_ROLLBACK = /; (?:previous installation restored|rolled back to [^;]+)(?:;|$)/u;
const ROLLBACK_FAILED = /; rollback failed(?=[:;]|$)/u;
const RECOVERY_SUCCEEDED = "; service recovery succeeded";
const RECOVERY_FAILED = "; service recovery failed";

function rollbackOutcome(status: UpdateFailure): UpdateStatus["rollback"] {
  if (status.rollback !== undefined || status.serviceRecovery !== undefined) return status.rollback;
  const error = status.error ?? "";
  if (ROLLBACK_FAILED.test(error)) return "failed";
  if (EXPLICIT_ROLLBACK.test(error)) return "restored";
}

function serviceRecoveryOutcome(status: UpdateFailure): UpdateStatus["serviceRecovery"] {
  if (status.serviceRecovery !== undefined || status.rollback !== undefined) {
    return status.serviceRecovery;
  }
  if (status.error?.includes(RECOVERY_FAILED)) return "failed";
  if (status.error?.includes(RECOVERY_SUCCEEDED)) return "succeeded";
}

export function updateRollbackUsable(status: UpdateFailure): boolean {
  return rollbackOutcome(status) === "restored" && serviceRecoveryOutcome(status) === "succeeded";
}

export function rollbackFailed(status: UpdateFailure): boolean {
  return rollbackOutcome(status) === "failed";
}

function isLegacyBackupCleanupFailure(status: UpdateStatus): boolean {
  return (
    status.installation === "macos-dmg" &&
    status.rollback === undefined &&
    status.serviceRecovery === undefined &&
    status.error === `Directory not empty (os error 66)${RECOVERY_SUCCEEDED}`
  );
}

export function describeUpdateWarning(
  status: UpdateStatus,
  messages: RendererSettingsMessages,
): { detail: string | undefined; diagnostic: string | null } {
  if (isLegacyBackupCleanupFailure(status)) {
    return { detail: messages.updateBackupCleanupDetail, diagnostic: null };
  }
  return {
    detail:
      serviceRecoveryOutcome(status) === "succeeded" ? messages.updateRestartRecovered : undefined,
    diagnostic: status.error,
  };
}

/**
 * The headline for a failed update: what went wrong, in the page's language when the failure
 * is known, followed by the reported outcomes of rollback and service recovery.
 */
export function describeUpdateFailure(
  status: UpdateFailure,
  messages: RendererSettingsMessages,
): string {
  const text = (status.error ?? "").replace(/^Error:\s*/u, "");
  const rollback = rollbackOutcome(status);
  const recovery = serviceRecoveryOutcome(status);
  const known =
    messages.locale !== "en"
      ? Object.entries(messages.locale === "es" ? UPDATE_FAILURE_SPANISH : UPDATE_FAILURE_CHINESE)
          .filter(([english]) => text.startsWith(english))
          .sort(([left], [right]) => right.length - left.length)[0]?.[1]
      : undefined;
  const summary = [known ?? messages.updateFailed];
  if (rollback === "restored" && recovery === "succeeded") {
    summary.push(messages.updateRollbackUsable);
  } else {
    if (rollback === "restored") summary.push(messages.updateRollbackSucceeded);
    if (rollback === "failed") summary.push(messages.updateRollbackFailed);
    if (recovery === "succeeded") summary.push(messages.updateRecoverySucceeded);
    if (recovery === "failed") summary.push(messages.updateRecoveryFailed);
  }
  return summary.join(messages.locale === "zh-CN" ? "" : " ");
}
