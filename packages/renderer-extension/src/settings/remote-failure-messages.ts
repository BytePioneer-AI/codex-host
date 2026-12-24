import type { RemoteText } from "./remote-connections-card.js";

/**
 * Chinese text for the failures the remote connections page can show. They are reported in
 * English by the SSH helper, the remote service and the Codex SSH bridge, which have no locale.
 *
 * Each key is the exact English message, or its fixed beginning when a detail follows a colon.
 * `tools/remote-failure-messages.test.mjs` checks that every key still appears in the
 * code that produces it, so rewording a message there cannot silently drop its translation.
 * Anything not listed here (SSH and Codex's own output, for example) is shown as received.
 */
export const REMOTE_FAILURE_CHINESE: Readonly<Record<string, string>> = Object.freeze({
  "Remote connection management is unavailable. Restart Codex through codexhost":
    "远程连接管理暂不可用，请通过 codexhost 重新启动 Codex",
  "Remote connection request timed out. Refresh before retrying": "远程连接请求超时，请刷新后再试",
  "Invalid remote connection request": "远程连接请求无效",
  // SSH helper: installing, updating and repairing over SSH.
  "Invalid SSH address or port": "SSH 地址或端口无效",
  "Install requires a published stable version": "只能安装已发布的正式版本",
  "SSH operation timed out; check the remote computer before retrying":
    "SSH 操作超时，请检查远程电脑后重试",
  "Remote service is already installed. Connect and use its update button":
    "远程服务已经安装，请连接后使用更新按钮",
  "Remote service is not installed. Use Install and connect instead":
    "远程服务尚未安装，请使用「安装并连接」",
  "This release is not published on npm, or the remote computer cannot reach the registry":
    "该版本尚未发布到 npm，或远程电脑无法访问 npm 仓库",
  "The requested release packages are not all available on npm yet; retry later":
    "新版组件在 npm 仓库中尚未齐备，当前版本可继续使用，请稍后重试",
  "Checking or downloading the release from npm timed out; retry later":
    "从 npm 查询或下载新版组件超时，当前版本未受影响，请稍后重试",
  "codexhost was installed but is not on the remote PATH. Update this remote manually":
    "codexhost 已安装，但不在远程电脑的 PATH 中，请在远程电脑上手动更新",
  "Only Mac and Linux remote computers are supported": "只支持 Mac 和 Linux 远程电脑",
  "Node.js was not detected over SSH. Install it on the remote computer or add it to the login shell PATH, then retry":
    "通过 SSH 未检测到 Node.js。请在远程电脑上安装，或将已安装的 Node.js 加入登录 shell 的 PATH 后重试",
  "npm was not detected over SSH. Install it on the remote computer or add it to the login shell PATH, then retry":
    "通过 SSH 未检测到 npm。请在远程电脑上安装，或将已安装的 npm 加入登录 shell 的 PATH 后重试",
  "Codex CLI was not detected over SSH. Install the command-line tool on the remote computer or add it to the login shell PATH, then retry. Codex Desktop is not required":
    "通过 SSH 未检测到 Codex CLI（命令行工具）。请在远程电脑上安装，或将已安装的 Codex CLI 加入登录 shell 的 PATH 后重试。无需安装 Codex 桌面端",
  "codexhost was not detected over SSH. Install it on the remote computer or add it to the login shell PATH, then retry":
    "通过 SSH 未检测到 codexhost。请在远程电脑上安装，或将已安装的 codexhost 加入登录 shell 的 PATH 后重试",
  "The active codexhost does not match the global npm installation. Uninstall only the remote service, or remove the package manually on the remote computer":
    "当前 codexhost 与 npm 全局安装位置不匹配。请选择仅卸载远程服务，或在远程电脑上手动卸载软件包",
  "The remote service was uninstalled, but removing the codexhost package failed. Check npm permissions on the remote computer and retry":
    "远程服务已卸载，但 codexhost 软件包卸载失败。请检查远程电脑上的 npm 权限后重试",
  "Remote Node.js is unsupported. Select Node.js 22.19 or later, except 23.x":
    "远程 Node.js 版本不受支持，请选择 Node.js 22.19 及以上版本，但不包括 23.x",
  "npm installation failed. Check network access and global installation permissions":
    "npm 安装失败，请检查网络和全局安装权限",
  "Remote service configuration failed. Check Codex CLI and the remote desktop login":
    "远程服务配置失败，请检查 Codex CLI 以及远程电脑的桌面登录状态",
  "Remote service could not stop. Check the remote service before retrying":
    "远程服务无法停止，请检查远程服务后重试",
  "Remote connection configuration could not be removed. Check file permissions":
    "无法移除远程连接配置，请检查文件权限",
  "The remote codexhost platform package is missing or incomplete. Reinstall @codexhost/cli on the remote computer, then retry":
    "远程电脑缺少或不完整的 codexhost 平台组件。请在远程电脑上重新安装 @codexhost/cli 后重试",
  "Another remote installation is in progress. Wait and check again":
    "另一项远程安装正在进行，请稍后重新检测",
  "Remote service was installed but could not start. Check the remote service and retry connecting":
    "远程服务已安装但无法启动，请检查远程服务后重新连接",
  "SSH failed. Check the address, key authentication and trusted host key":
    "SSH 连接失败，请检查地址、密钥认证以及主机密钥是否已信任",
  "Unexpected SSH inspection response": "SSH 检测返回了无法识别的结果",
  "SSH installation failed; check the remote computer and retry":
    "SSH 安装失败，请检查远程电脑后重试",
  "SSH installation helper is unavailable. Update local codexhost and restart.":
    "SSH 安装组件不可用，请更新本机 codexhost 后重启",
  "SSH installation must run from the local computer": "SSH 安装只能从本机发起",
  "An SSH operation is already running for this connection": "这个连接已有 SSH 操作正在进行",

  // Remote service: updating or restarting itself.
  "Another codexhost update is active; finish it before retrying":
    "另一项 codexhost 更新正在进行，请等它完成后重试",
  "The remote installation changed before the update acquired its lock; refresh and retry":
    "更新开始前远程安装发生了变化，请刷新后重试",
  "Could not identify the global npm installation": "无法识别远程电脑的全局 npm 安装",
  "npm uses a different global installation; update this remote manually":
    "远程电脑的 npm 使用了另一处全局安装，请在远程电脑上手动更新",
  "The requested release is unavailable or npm cannot reach the registry":
    "目标版本不存在，或远程电脑无法访问 npm 仓库",
  "npm installation failed; check remote network access and write permissions":
    "npm 安装失败，请检查远程电脑的网络和写入权限",
  "Installed remote version does not match the requested version":
    "远程安装的版本与请求的版本不一致",
  "The remote platform package is missing; reinstall codexhost on the remote computer":
    "远程平台组件缺失，请在远程电脑上重新安装 codexhost",
  "Remote stop failed": "更新已安装，但停止旧服务失败",
  "Remote install failed": "更新已安装，但重新配置远程服务失败",
  "Remote start failed": "更新已安装，但启动远程服务失败",
  "The previous remote update was interrupted; retry the update": "上一次远程更新被中断，请重试",
  "Remote updater did not start": "远程更新程序未能启动",
  "Remote updater could not be started": "无法启动远程更新程序",
  "Remote updater is unavailable": "远程更新程序不可用",
  "Another remote update is already pending": "已有另一项远程更新在等待执行",
  "Remote update requires an npm installation with the current updater":
    "远程更新需要通过 npm 安装并带有当前版本的更新程序",
  "Remote downgrades are not automatic; update this computer first":
    "不会自动降低远程版本，请先更新本机",
  "The remote installation changed; refresh versions before retrying":
    "远程安装发生了变化，请刷新版本后重试",
  "Remote service is updating; reconnect shortly": "远程服务正在更新，请稍后重新连接",
  "Runtime version management is unavailable in this build": "当前构建不支持版本管理",

  // This window's bridge to the remote service.
  "Remote service did not respond; reconnect and retry": "远程服务没有响应，请重新连接后重试",
  "SSH installation is unavailable; update local codexhost and restart":
    "SSH 安装不可用，请更新本机 codexhost 后重启",
  "Version management is unavailable; update codexhost on this host and reconnect":
    "版本管理不可用，请更新这台电脑上的 codexhost 后重新连接",
  "Remote update is unavailable; update this remote once and reconnect":
    "远程更新不可用，请先手动更新一次这台远程电脑再重新连接",

  // Codex SSH bridge: reading and saving connections.
  "Codex SSH settings are unavailable in this window": "此窗口无法使用 Codex SSH 设置",
  "Codex SSH request failed; check the native Connections settings":
    "Codex SSH 请求失败，请检查原生的连接设置",
  "Invalid Codex SSH response": "Codex SSH 返回了无法识别的结果",
  "Codex SSH request timed out; refresh before retrying": "Codex SSH 请求超时，请刷新后重试",
  "Invalid Codex SSH connection list": "Codex 返回的 SSH 连接列表无法识别",
  "This Codex version uses an unsupported SSH configuration; open native settings":
    "当前 Codex 版本的 SSH 配置格式不受支持，请在原生设置中管理",
  "This connection changed in Codex. Refresh and edit it again.":
    "这个连接已在 Codex 中被修改，请刷新后重新编辑",
  "Enter a name, SSH hostname (or alias), and a port between 1 and 65535":
    "请填写名称、SSH 主机名（或别名），端口需在 1 到 65535 之间",
  "A connection with this name already exists": "已存在同名的连接",
  "Edit SSH-config connection details in native Codex settings":
    "来自 SSH 配置的连接，请在 Codex 原生设置中修改详细信息",
  "Invalid Codex connection state": "Codex 返回的连接状态无法识别",
});

const REMOTE_FAILURE_SPANISH: Readonly<Record<string, string>> = Object.freeze({
  "Remote connection management is unavailable. Restart Codex through codexhost":
    "La administración de conexiones remotas no está disponible. Reinicia Codex mediante codexhost",
  "Remote connection request timed out. Refresh before retrying":
    "La solicitud de conexión remota agotó el tiempo de espera. Actualiza antes de volver a intentarlo",
  "Invalid remote connection request": "Solicitud de conexión remota no válida",
  // SSH helper: installing, updating and repairing over SSH.
  "Invalid SSH address or port": "Dirección o puerto SSH no válido",
  "Install requires a published stable version":
    "La instalación requiere una versión estable publicada",
  "SSH operation timed out; check the remote computer before retrying":
    "La operación SSH agotó el tiempo de espera; revisa el equipo remoto antes de volver a intentarlo",
  "Remote service is already installed. Connect and use its update button":
    "El servicio remoto ya está instalado. Conéctate y usa su botón de actualización",
  "Remote service is not installed. Use Install and connect instead":
    "El servicio remoto no está instalado. Usa Instalar y conectar en su lugar",
  "This release is not published on npm, or the remote computer cannot reach the registry":
    "Esta versión no está publicada en npm o el equipo remoto no puede acceder al registro",
  "The requested release packages are not all available on npm yet; retry later":
    "No todos los paquetes de la versión solicitada están disponibles en npm todavía; vuelve a intentarlo más tarde",
  "Checking or downloading the release from npm timed out; retry later":
    "La comprobación o descarga de la versión desde npm agotó el tiempo de espera; vuelve a intentarlo más tarde",
  "codexhost was installed but is not on the remote PATH. Update this remote manually":
    "codexhost se instaló, pero no está en el PATH remoto. Actualiza este equipo remoto manualmente",
  "Only Mac and Linux remote computers are supported":
    "Solo se admiten equipos remotos con Mac y Linux",
  "Node.js was not detected over SSH. Install it on the remote computer or add it to the login shell PATH, then retry":
    "No se detectó Node.js mediante SSH. Instálalo en el equipo remoto o agrégalo al PATH del shell de inicio de sesión y vuelve a intentarlo",
  "npm was not detected over SSH. Install it on the remote computer or add it to the login shell PATH, then retry":
    "No se detectó npm mediante SSH. Instálalo en el equipo remoto o agrégalo al PATH del shell de inicio de sesión y vuelve a intentarlo",
  "Codex CLI was not detected over SSH. Install the command-line tool on the remote computer or add it to the login shell PATH, then retry. Codex Desktop is not required":
    "No se detectó Codex CLI mediante SSH. Instala la herramienta de línea de comandos en el equipo remoto o agrégala al PATH del shell de inicio de sesión y vuelve a intentarlo. No se requiere Codex Desktop",
  "codexhost was not detected over SSH. Install it on the remote computer or add it to the login shell PATH, then retry":
    "No se detectó codexhost mediante SSH. Instálalo en el equipo remoto o agrégalo al PATH del shell de inicio de sesión y vuelve a intentarlo",
  "The active codexhost does not match the global npm installation. Uninstall only the remote service, or remove the package manually on the remote computer":
    "El codexhost activo no coincide con la instalación global de npm. Desinstala solo el servicio remoto o elimina el paquete manualmente en el equipo remoto",
  "The remote service was uninstalled, but removing the codexhost package failed. Check npm permissions on the remote computer and retry":
    "Se desinstaló el servicio remoto, pero no se pudo eliminar el paquete codexhost. Revisa los permisos de npm en el equipo remoto y vuelve a intentarlo",
  "Remote Node.js is unsupported. Select Node.js 22.19 or later, except 23.x":
    "La versión remota de Node.js no es compatible. Selecciona Node.js 22.19 o posterior, excepto 23.x",
  "npm installation failed. Check network access and global installation permissions":
    "La instalación con npm falló. Revisa el acceso a la red y los permisos de instalación global",
  "Remote service configuration failed. Check Codex CLI and the remote desktop login":
    "Falló la configuración del servicio remoto. Revisa Codex CLI y el inicio de sesión del escritorio remoto",
  "Remote service could not stop. Check the remote service before retrying":
    "No se pudo detener el servicio remoto. Revisa el servicio remoto antes de volver a intentarlo",
  "Remote connection configuration could not be removed. Check file permissions":
    "No se pudo eliminar la configuración de la conexión remota. Revisa los permisos de archivo",
  "The remote codexhost platform package is missing or incomplete. Reinstall @codexhost/cli on the remote computer, then retry":
    "El paquete de plataforma remoto de codexhost falta o está incompleto. Reinstala @codexhost/cli en el equipo remoto y vuelve a intentarlo",
  "Another remote installation is in progress. Wait and check again":
    "Hay otra instalación remota en curso. Espera y vuelve a comprobar",
  "Remote service was installed but could not start. Check the remote service and retry connecting":
    "El servicio remoto se instaló, pero no pudo iniciarse. Revisa el servicio remoto y vuelve a intentar conectarte",
  "SSH failed. Check the address, key authentication and trusted host key":
    "SSH falló. Revisa la dirección, la autenticación con clave y la clave de host de confianza",
  "Unexpected SSH inspection response": "Respuesta de inspección SSH inesperada",
  "SSH installation failed; check the remote computer and retry":
    "La instalación mediante SSH falló; revisa el equipo remoto y vuelve a intentarlo",
  "SSH installation helper is unavailable. Update local codexhost and restart.":
    "El asistente de instalación SSH no está disponible. Actualiza codexhost local y reinicia.",
  "SSH installation must run from the local computer":
    "La instalación SSH debe ejecutarse desde el equipo local",
  "An SSH operation is already running for this connection":
    "Ya hay una operación SSH en ejecución para esta conexión",

  // Remote service: updating or restarting itself.
  "Another codexhost update is active; finish it before retrying":
    "Hay otra actualización de codexhost activa; finalízala antes de volver a intentarlo",
  "The remote installation changed before the update acquired its lock; refresh and retry":
    "La instalación remota cambió antes de que la actualización adquiriera su bloqueo; actualiza y vuelve a intentarlo",
  "Could not identify the global npm installation":
    "No se pudo identificar la instalación global de npm",
  "npm uses a different global installation; update this remote manually":
    "npm usa una instalación global diferente; actualiza este equipo remoto manualmente",
  "The requested release is unavailable or npm cannot reach the registry":
    "La versión solicitada no está disponible o npm no puede acceder al registro",
  "npm installation failed; check remote network access and write permissions":
    "La instalación con npm falló; revisa el acceso a la red remota y los permisos de escritura",
  "Installed remote version does not match the requested version":
    "La versión remota instalada no coincide con la versión solicitada",
  "The remote platform package is missing; reinstall codexhost on the remote computer":
    "Falta el paquete de plataforma remoto; reinstala codexhost en el equipo remoto",
  "Remote stop failed": "No se pudo detener el servicio remoto",
  "Remote install failed": "Error en la instalación remota",
  "Remote start failed": "Error en el inicio remoto",
  "The previous remote update was interrupted; retry the update":
    "La actualización remota anterior se interrumpió; reintenta la actualización",
  "Remote updater did not start": "El actualizador remoto no se inició",
  "Remote updater could not be started": "No se pudo iniciar el actualizador remoto",
  "Remote updater is unavailable": "El actualizador remoto no está disponible",
  "Another remote update is already pending": "Ya hay otra actualización remota pendiente",
  "Remote update requires an npm installation with the current updater":
    "La actualización remota requiere una instalación de npm con el actualizador actual",
  "Remote downgrades are not automatic; update this computer first":
    "Volver a una versión anterior en remoto no es automático; actualiza este equipo primero",
  "The remote installation changed; refresh versions before retrying":
    "La instalación remota cambió; actualiza las versiones antes de reintentar",
  "Remote service is updating; reconnect shortly":
    "El servicio remoto se está actualizando; vuelve a conectarte en breve",
  "Runtime version management is unavailable in this build":
    "La gestión de versiones en tiempo de ejecución no está disponible en esta compilación",

  // This window's bridge to the remote service.
  "Remote service did not respond; reconnect and retry":
    "El servicio remoto no respondió; vuelve a conectarte y reintenta",
  "SSH installation is unavailable; update local codexhost and restart":
    "La instalación SSH no está disponible; actualiza codexhost local y reinicia",
  "Version management is unavailable; update codexhost on this host and reconnect":
    "La gestión de versiones no está disponible; actualiza codexhost en este Host y vuelve a conectarte",
  "Remote update is unavailable; update this remote once and reconnect":
    "La actualización remota no está disponible; actualiza este equipo remoto una vez y vuelve a conectarte",

  // Codex SSH bridge: reading and saving connections.
  "Codex SSH settings are unavailable in this window":
    "La configuración de SSH de Codex no está disponible en esta ventana",
  "Codex SSH request failed; check the native Connections settings":
    "Error en la solicitud SSH de Codex; revisa la configuración nativa de Conexiones",
  "Invalid Codex SSH response": "Respuesta SSH de Codex no válida",
  "Codex SSH request timed out; refresh before retrying":
    "Se agotó el tiempo de espera de la solicitud SSH de Codex; actualiza antes de reintentar",
  "Invalid Codex SSH connection list": "Lista de conexiones SSH de Codex no válida",
  "This Codex version uses an unsupported SSH configuration; open native settings":
    "Esta versión de Codex usa una configuración SSH no compatible; abre la configuración nativa",
  "This connection changed in Codex. Refresh and edit it again.":
    "Esta conexión cambió en Codex. Actualiza y vuelve a editarla.",
  "Enter a name, SSH hostname (or alias), and a port between 1 and 65535":
    "Ingresa un nombre, un nombre de host SSH (o alias) y un puerto entre 1 y 65535",
  "A connection with this name already exists": "Ya existe una conexión con este nombre",
  "Edit SSH-config connection details in native Codex settings":
    "Edita los detalles de la conexión de configuración SSH en la configuración nativa de Codex",
  "Invalid Codex connection state": "Estado de conexión de Codex no válido",
});

/** Shows a known failure in the page's language; unknown text is returned unchanged. */
export function localizeRemoteFailure(message: string, t: RemoteText): string {
  // Failures recorded with String(error) carry the error's class name.
  const text = message.replace(/^Error:\s*/u, "");
  const detail = text.indexOf(": ");
  const key = Object.hasOwn(REMOTE_FAILURE_CHINESE, text)
    ? text
    : detail > 0
      ? text.slice(0, detail)
      : text;
  if (!Object.hasOwn(REMOTE_FAILURE_CHINESE, key)) return text;
  return t(REMOTE_FAILURE_CHINESE[key] ?? text, text, REMOTE_FAILURE_SPANISH[key] ?? text);
}
