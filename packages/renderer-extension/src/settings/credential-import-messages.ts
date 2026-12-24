export const credentialImportEnglish = {
  sectionTitle: "Accounts in Pi",
  sectionHint: "Copy a local Codex or Grok login into a Pi model entry.",
  sectionImport: "Import account",
  sectionEmpty:
    "No logins in Pi yet. Use “Import account”, or “Import into Pi” on a Codex or Grok account above.",
  rowReimport: "Copy again",
  rowRemove: "Remove",
  othersTitle: "Pi's own logins",
  typeOauth: "OAuth",
  typeApiKey: "API Key",
  typeOther: "Other",
  failed:
    "Could not complete the operation. Refresh the page, check the source login and Pi installation, or choose an unused entry name.",
  add: "Import into Pi",
  importedHint: "Pi · {name}/… · Copied",
  entry: "Entry in Pi",
  name: "Model entry name",
  source: "Source account",
  sourceCurrent: "Current login",
  sourceImported: "Already in Pi as {name}/…; another entry can be added",
  preview: "Creates {name}/… in Pi. Existing Provider configurations remain unchanged.",
  warning:
    "Copies the current authorization once; it does not synchronize logins or add quota. Pi and the original app may refresh the same token, which can require signing in again. Usage follows this Provider's billing rules.",
  confirm: "Confirm import",
  cancel: "Cancel",
  reimport: "Copy authorization again",
  reimportPreview:
    "Replaces only the imported credential for {name}/… using the same source account. Other Pi configurations remain unchanged.",
  remove: "Remove from Pi",
  removeWarning:
    "Remove {name}/… and its imported credential from Pi? The original login and other Pi configurations are not affected. Sessions using this entry may stop working.",
  copied: "Copied",
  invalidName:
    "Use 1–48 lowercase letters, digits or hyphens, starting with a letter. Choose a new, unused name.",
  doneTitle: "Copied to Pi",
  done: "New Pi sessions can use this entry right away; no restart needed. If an already open session does not list it, reopen that session. Copying does not verify model calls; start a Pi session with it to check.",
  close: "Done",
};

export const credentialImportSpanish: CredentialImportMessages = {
  sectionTitle: "Cuentas en Pi",
  sectionHint: "Copia un inicio de sesión local de Codex o Grok en una entrada de modelo de Pi.",
  sectionImport: "Importar cuenta",
  sectionEmpty:
    "Aún no hay inicios de sesión en Pi. Usa “Importar cuenta” o “Importar en Pi” en una cuenta de Codex o Grok de arriba.",
  rowReimport: "Copiar de nuevo",
  rowRemove: "Eliminar",
  othersTitle: "Inicios de sesión propios de Pi",
  typeOauth: "OAuth",
  typeApiKey: "Clave de API",
  typeOther: "Otros",
  failed:
    "No se pudo completar la operación. Actualiza la página, verifica el inicio de sesión de origen y la instalación de Pi, o elige un nombre de entrada sin usar.",
  add: "Importar en Pi",
  importedHint: "Pi · {name}/… · Copiado",
  entry: "Entrada en Pi",
  name: "Nombre de la entrada de modelo",
  source: "Cuenta de origen",
  sourceCurrent: "Inicio de sesión actual",
  sourceImported: "Ya está en Pi como {name}/…; se puede agregar otra entrada",
  preview: "Crea {name}/… en Pi. Las configuraciones existentes del proveedor no cambian.",
  warning:
    "Copia la autorización actual una sola vez; no sincroniza inicios de sesión ni agrega cuota. Pi y la aplicación original pueden renovar el mismo token, lo que puede requerir iniciar sesión de nuevo. El uso sigue las reglas de facturación de este proveedor.",
  confirm: "Confirmar importación",
  cancel: "Cancelar",
  reimport: "Copiar autorización de nuevo",
  reimportPreview:
    "Reemplaza solo la credencial importada para {name}/… usando la misma cuenta de origen. Las demás configuraciones de Pi no cambian.",
  remove: "Quitar de Pi",
  removeWarning:
    "¿Quitar {name}/… y su credencial importada de Pi? El inicio de sesión original y las demás configuraciones de Pi no se ven afectados. Las sesiones que usen esta entrada podrían dejar de funcionar.",
  copied: "Copiado",
  invalidName:
    "Usa de 1 a 48 letras minúsculas, dígitos o guiones, empezando por una letra. Elige un nombre nuevo y sin usar.",
  doneTitle: "Copiado en Pi",
  done: "Las nuevas sesiones de Pi pueden usar esta entrada de inmediato, sin reiniciar. Si una sesión ya abierta no la muestra, vuélvela a abrir. Copiar no verifica las llamadas al modelo; inicia una sesión de Pi con ella para comprobarlo.",
  close: "Listo",
};
export type CredentialImportMessages = typeof credentialImportEnglish;
export const credentialImportChinese: CredentialImportMessages = {
  sectionTitle: "Pi 中的账号",
  sectionHint: "把 Codex、Grok 的本地登录复制成 Pi 的模型入口",
  sectionImport: "导入账号",
  sectionEmpty:
    "Pi 中还没有登录。点击「导入账号」，或上方 Codex、Grok 账号行的「导入到 Pi」即可导入。",
  rowReimport: "重新导入",
  rowRemove: "移除",
  othersTitle: "Pi 自有配置",
  typeOauth: "OAuth",
  typeApiKey: "API Key",
  typeOther: "其他",
  failed: "操作未完成。请刷新页面，检查来源登录和 Pi 安装，或换一个未使用的入口名称。",
  add: "导入到 Pi",
  importedHint: "Pi · {name}/… · 已复制",
  entry: "Pi 中的入口",
  name: "模型入口名称",
  source: "来源账号",
  sourceCurrent: "当前登录",
  sourceImported: "已导入为 {name}/…，可再新增一个入口",
  preview: "将在 Pi 中新增 {name}/…，保留全部已有 Provider 配置。",
  warning:
    "仅复制当前授权，不持续同步登录，也不增加额度。Pi 与原生工具分别刷新同一凭证时，可能需要重新登录。实际用量遵循该 Provider 的计费规则。",
  confirm: "确认导入",
  cancel: "取消",
  reimport: "重新导入凭证",
  reimportPreview: "使用同一来源账号更新 {name}/… 的导入凭证，不修改其他 Pi 配置。",
  remove: "从 Pi 移除",
  removeWarning:
    "从 Pi 移除 {name}/… 及其导入凭证？不影响来源登录和其他 Pi 配置。使用此入口的会话可能无法继续调用。",
  copied: "已复制",
  invalidName: "请输入 1–48 位小写字母、数字或连字符，以字母开头，并使用未占用的新名称。",
  doneTitle: "已复制到 Pi",
  done: "新开的 Pi 会话即可选用该入口，无需重启。已打开的会话若没有看到，重新打开该会话即可。复制不代表已验证模型调用，可在 Pi 会话中选用该入口检验。",
  close: "完成",
};
