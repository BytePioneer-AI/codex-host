/** Localized copy and locale resolution for `codexhost web pair`. */

export type PairLocale = "zh" | "en" | "es";

export function parsePairLocale(value: string): PairLocale {
  const normalized = value.trim().toLowerCase();
  if (normalized === "zh" || normalized === "en" || normalized === "es") return normalized;
  throw new Error("--lang must be zh, en or es");
}

export function detectPairLocale(env: NodeJS.ProcessEnv = process.env): PairLocale {
  for (const key of ["CODEXHOST_UI_LOCALE", "LC_ALL", "LC_MESSAGES", "LANG"] as const) {
    const raw = env[key]?.trim();
    if (!raw) continue;
    if (/^es(?:[-_.]|$)/iu.test(raw)) return "es";
    return /^zh(?:[-_.]|$)/iu.test(raw) ? "zh" : "en";
  }
  return "en";
}

export interface PairMessages {
  readonly wizardBanner: string;
  readonly languagePrompt: string;
  readonly languageDefaultBadge: string;
  readonly languageSummary: string;
  readonly modePrompt: string;
  readonly modeSummary: string;
  readonly modeOfficialLabel: string;
  readonly modeSelfHostedLabel: string;
  readonly modeLanLabel: string;
  readonly modePublicUrlLabel: string;
  readonly currentBadge: string;
  readonly recommendedBadge: string;
  readonly previewControlHost: (host: string) => string;
  readonly previewCurrentAddress: (url: string) => string;
  readonly previewStatusConnected: string;
  readonly previewStatusConnecting: string;
  readonly previewStatusOff: string;
  readonly previewOfficialNote: string;
  readonly previewOfficialSwitchNote: (customHost: string) => string;
  readonly previewSelfHostedSaved: (host: string) => string;
  readonly previewSelfHostedUnset: string;
  readonly previewSelfHostedNote: string;
  readonly previewLanEnabled: string;
  readonly previewLanLoopbackOnly: string;
  readonly previewLanCandidates: (urls: string[]) => string;
  readonly previewLanNoCandidates: string;
  readonly previewLanHttpWarning: string;
  readonly previewPublicUrlSaved: (url: string) => string;
  readonly previewPublicUrlUnset: string;
  readonly previewTrustedProxiesSaved: (proxies: string) => string;
  readonly previewPublicUrlNote: string;
  readonly confirmYes: string;
  readonly confirmNo: string;
  readonly confirmSwitchToOfficial: (customHost: string) => string;
  readonly confirmSwitchRelay: (currentDesc: string, targetHost: string) => string;
  readonly confirmEnableLan: string;
  readonly confirmSavePublicUrl: string;
  readonly relayConflictPrompt: (currentDesc: string, targetHost: string) => string;
  readonly relayConflictReuse: (currentDesc: string) => string;
  readonly relayConflictSwitch: (targetHost: string) => string;
  readonly relayConflictCancel: string;
  readonly promptSelfHostedHost: string;
  readonly promptSelfHostedHostHint: string;
  readonly invalidRelayHost: string;
  readonly promptInviteCode: string;
  readonly promptInviteCodeHint: string;
  readonly promptOfficialName: string;
  readonly promptOfficialNameHint: string;
  readonly promptSelfHostedName: string;
  readonly promptSelfHostedNameHint: string;
  readonly invalidOfficialName: string;
  readonly invalidSelfHostedName: string;
  readonly inviteRequiredNotice: string;
  readonly nameTakenNotice: string;
  readonly promptPublicUrl: string;
  readonly promptPublicUrlHint: string;
  readonly promptTrustedProxy: string;
  readonly promptTrustedProxyHint: string;
  readonly promptTrustedProxyClearHint: string;
  readonly selectLanIpPrompt: string;
  readonly waitingOfficialRelay: string;
  readonly waitingSelfHostedRelay: (host: string) => string;
  readonly waitingWebRestartLan: string;
  readonly waitingWebRestartPublicUrl: string;
  readonly lanNoAddressError: string;
  readonly lanForegroundUnavailable: string;
  readonly publicUrlForegroundUnavailable: string;
  readonly restartTimeoutError: string;
  readonly outputHeader: string;
  readonly outputUrlLabel: string;
  readonly outputTokenLabel: string;
  readonly outputPhoneLabel: string;
  readonly outputQrHint: string;
  readonly outputLanHttpNote: string;
  readonly outputPublicHttpNote: string;
  readonly cancelled: string;
}

const ZH: PairMessages = {
  wizardBanner: "codexhost web pair · 远程配对向导",
  languagePrompt: "选择语言 / Language (↑↓ / 1-3 选择，Enter 确认，Esc 退出)",
  languageDefaultBadge: "[默认]",
  languageSummary: "语言",
  modePrompt: "选择远程连接方式 (↑↓ / 1-4 选择，Enter 确认，Esc 退出)",
  modeSummary: "连接方式",
  modeOfficialLabel: "官方加密中转（推荐）",
  modeSelfHostedLabel: "自建加密中转",
  modeLanLabel: "局域网直连 (LAN)",
  modePublicUrlLabel: "自定义公网地址 (Public URL)",
  currentBadge: "[当前]",
  recommendedBadge: "[推荐]",
  previewControlHost: (host) => `控制主机: ${host}`,
  previewCurrentAddress: (url) => `预估/当前地址: ${url}`,
  previewStatusConnected: "当前状态: 已连接并就绪",
  previewStatusConnecting: "当前状态: 连接/签发证书中",
  previewStatusOff: "当前状态: 未开启",
  previewOfficialNote: "无需开放入站端口，TLS 在本机终端解密，适合跨网络随时访问。",
  previewOfficialSwitchNote: (customHost) =>
    `当前正使用自建中转 (${customHost})，选择后将先确认再切换。`,
  previewSelfHostedSaved: (host) => `已保存控制主机: ${host}`,
  previewSelfHostedUnset: "尚未配置自建中转控制主机名。",
  previewSelfHostedNote: "使用自己部署的 Relay 服务与域名，支持直接回车复用已保存主机名。",
  previewLanEnabled: "当前监听: 全网卡 (0.0.0.0)，可直接生成局域网链接。",
  previewLanLoopbackOnly:
    "当前仅监听本机 (127.0.0.1)，开启将切换为全网卡监听并保留既有连接（仅回退路径会短暂重启，不影响 Host 正在运行的任务）。",
  previewLanCandidates: (urls) => `检测到地址: ${urls.join(", ")}`,
  previewLanNoCandidates: "暂未检测到可用的非回环网卡地址。",
  previewLanHttpWarning: "提示: 局域网直连使用 HTTP 明文传输，请仅在可信内网使用。",
  previewPublicUrlSaved: (url) => `已保存公网地址: ${url}`,
  previewPublicUrlUnset: "尚未配置自定义公网地址。",
  previewTrustedProxiesSaved: (proxies) => `已保存可信代理 IP: ${proxies}`,
  previewPublicUrlNote:
    "适用于 nginx / Cloudflare Tunnel / frp 等自备反代；修改配置后将原位重启 Web（不影响 Host 任务）。",
  confirmYes: "是，继续",
  confirmNo: "否，取消",
  confirmSwitchToOfficial: (customHost) =>
    `当前已开启自建中转 (${customHost})，是否先关闭并切换到官方中转？`,
  confirmSwitchRelay: (currentDesc, targetHost) =>
    `当前已开启中转 (${currentDesc})，是否先关闭并切换到 ${targetHost}？`,
  confirmEnableLan:
    "开启局域网直连需要切换为全网卡监听 (0.0.0.0)；正常情况下将在进程内切换并保留既有连接，仅必要时短暂重启 Web（不影响 Host 正在运行的任务）。是否继续？",
  confirmSavePublicUrl:
    "保存自定义公网地址配置将原位重启 Web（约 1-2 秒，不影响 Host 正在运行的任务）。是否继续？",
  relayConflictPrompt: (currentDesc, targetHost) =>
    `已存在不同的中转配置 (${currentDesc})，如何处理 --relay ${targetHost}？`,
  relayConflictReuse: (currentDesc) => `复用当前配置 (${currentDesc})`,
  relayConflictSwitch: (targetHost) => `关闭旧配置并切换到 ${targetHost}`,
  relayConflictCancel: "取消",
  promptSelfHostedHost: "输入自建中转控制主机名",
  promptSelfHostedHostHint: "例如 relay.example.com",
  invalidRelayHost: "请输入有效的 DNS 主机名（不含协议、端口或路径，例如 relay.example.com）",
  promptInviteCode: "输入官方中转邀请码（留空取消）",
  promptInviteCodeHint: "invite code",
  promptOfficialName: "可选：输入自定义地址名（留空由中转自动分配）",
  promptOfficialNameHint: "4-20 位小写字母或数字",
  promptSelfHostedName: "输入新的设备地址名（留空由中转自动分配）",
  promptSelfHostedNameHint: "小写字母、数字或连字符",
  invalidOfficialName: "官方地址名需为 4-20 位小写字母或数字，或留空自动分配",
  invalidSelfHostedName: "地址名只能包含小写字母、数字和中间连字符，或留空自动分配",
  inviteRequiredNotice: "官方中转需要有效邀请码才能注册，请按提示输入后重试。",
  nameTakenNotice: "该设备地址名已被占用，请更换一个新的名称后重试。",
  promptPublicUrl: "输入自定义公网地址 (Site Root URL)",
  promptPublicUrlHint: "例如 https://code.example.com",
  promptTrustedProxy: "可选：输入直连反代的可信代理 IP（逗号分隔，回车跳过/保留）",
  promptTrustedProxyHint: "例如 127.0.0.1",
  promptTrustedProxyClearHint: "回车保留当前值，输入 - 清除",
  selectLanIpPrompt: "检测到多个内网地址，选择要生成配对链接的地址",
  waitingOfficialRelay: "正在等待官方加密中转连接与证书就绪…",
  waitingSelfHostedRelay: (host) => `正在等待自建中转 (${host}) 连接与证书就绪…`,
  waitingWebRestartLan: "正在开启全网卡监听并等待 Web 就绪…",
  waitingWebRestartPublicUrl: "正在保存公网地址并等待 Web 原位重启完成…",
  lanNoAddressError: "未检测到可供其他设备访问的局域网或 Tailscale IP 地址。",
  lanForegroundUnavailable:
    "当前 Web 运行在前台模式，不支持动态切换局域网监听；请用 `codexhost web --host 0.0.0.0` 或后台模式重试。",
  publicUrlForegroundUnavailable:
    "当前 Web 运行在前台模式，不支持通过配对修改公网地址；请改用 `--public-url` 启动参数或后台模式。",
  restartTimeoutError: "等待后台 Web 重启就绪超时，请检查 `codexhost status` 后重试。",
  outputHeader: "请在「添加远程主机」中填入以下信息，或直接用手机扫码登录：",
  outputUrlLabel: "  URL:   ",
  outputTokenLabel: "  Token: ",
  outputPhoneLabel: "  Phone: ",
  outputQrHint: "手机相机扫码或打开上方 Phone 链接（含访问令牌，请勿泄露）：",
  outputLanHttpNote: "注意: 局域网直连采用 HTTP 明文传输，请仅在受信任的同一局域网内使用。",
  outputPublicHttpNote: "注意: 当前公网地址为 HTTP 明文传输，公网环境强烈建议配置 HTTPS。",
  cancelled: "已取消配对。",
};

const EN: PairMessages = {
  wizardBanner: "codexhost web pair · Remote Pairing Wizard",
  languagePrompt: "选择语言 / Language (↑↓ / 1-3 to select, Enter to confirm, Esc to exit)",
  languageDefaultBadge: "[Default]",
  languageSummary: "Language",
  modePrompt: "Choose remote access mode (↑↓ / 1-4 to select, Enter to confirm, Esc to exit)",
  modeSummary: "Access mode",
  modeOfficialLabel: "Official Encrypted Relay (Recommended)",
  modeSelfHostedLabel: "Self-hosted Relay",
  modeLanLabel: "LAN Direct Access",
  modePublicUrlLabel: "Custom Public URL",
  currentBadge: "[Current]",
  recommendedBadge: "[Recommended]",
  previewControlHost: (host) => `Control host: ${host}`,
  previewCurrentAddress: (url) => `Address: ${url}`,
  previewStatusConnected: "Status: Connected and ready",
  previewStatusConnecting: "Status: Connecting / issuing TLS certificate",
  previewStatusOff: "Status: Off",
  previewOfficialNote:
    "No inbound ports needed; TLS terminates on this machine for cross-network access.",
  previewOfficialSwitchNote: (customHost) =>
    `Currently using self-hosted relay (${customHost}); you will be asked to confirm switching.`,
  previewSelfHostedSaved: (host) => `Saved control host: ${host}`,
  previewSelfHostedUnset: "No self-hosted relay control hostname saved yet.",
  previewSelfHostedNote:
    "Connect through your own relay server and domain; press Enter to reuse a saved host.",
  previewLanEnabled: "Listener: All interfaces (0.0.0.0) — ready to generate LAN pairing link.",
  previewLanLoopbackOnly:
    "Listener: Loopback only (127.0.0.1). Enabling LAN switches in place and keeps existing connections (only fallback paths restart Web; Host tasks stay unaffected).",
  previewLanCandidates: (urls) => `Detected addresses: ${urls.join(", ")}`,
  previewLanNoCandidates: "No non-loopback network interface addresses detected yet.",
  previewLanHttpWarning: "Note: LAN access uses unencrypted HTTP; use only on trusted networks.",
  previewPublicUrlSaved: (url) => `Saved Public URL: ${url}`,
  previewPublicUrlUnset: "No custom Public URL configured yet.",
  previewTrustedProxiesSaved: (proxies) => `Saved trusted proxy IP(s): ${proxies}`,
  previewPublicUrlNote:
    "For nginx, Cloudflare Tunnel, or frp reverse proxies; saving restarts Web in place (Host tasks stay unaffected).",
  confirmYes: "Yes, continue",
  confirmNo: "No, cancel",
  confirmSwitchToOfficial: (customHost) =>
    `Self-hosted relay (${customHost}) is currently active. Disable it and switch to the official relay?`,
  confirmSwitchRelay: (currentDesc, targetHost) =>
    `A relay (${currentDesc}) is currently active. Disable it and switch to ${targetHost}?`,
  confirmEnableLan:
    "Enabling LAN access switches Web to 0.0.0.0 in place and keeps existing connections (Web only restarts briefly if fallback is needed; running Host tasks are NOT interrupted). Continue?",
  confirmSavePublicUrl:
    "Saving Public URL settings restarts Web in place (~1-2s; running Host tasks are NOT interrupted). Continue?",
  relayConflictPrompt: (currentDesc, targetHost) =>
    `A different relay (${currentDesc}) is already configured. How should --relay ${targetHost} proceed?`,
  relayConflictReuse: (currentDesc) => `Reuse current configuration (${currentDesc})`,
  relayConflictSwitch: (targetHost) => `Disable current relay and switch to ${targetHost}`,
  relayConflictCancel: "Cancel",
  promptSelfHostedHost: "Enter self-hosted relay control hostname",
  promptSelfHostedHostHint: "e.g. relay.example.com",
  invalidRelayHost:
    "Enter a valid DNS hostname without scheme, port, or path (e.g. relay.example.com)",
  promptInviteCode: "Enter official relay invite code (leave blank to cancel)",
  promptInviteCodeHint: "invite code",
  promptOfficialName: "Optional: enter a custom address name (leave blank to auto-assign)",
  promptOfficialNameHint: "4-20 lowercase letters or digits",
  promptSelfHostedName: "Enter a new address name (leave blank to auto-assign)",
  promptSelfHostedNameHint: "lowercase letters, digits, or hyphens",
  invalidOfficialName:
    "Official address names must be 4-20 lowercase letters or digits, or blank to auto-assign",
  invalidSelfHostedName:
    "Address names must use lowercase letters, digits, or internal hyphens, or blank to auto-assign",
  inviteRequiredNotice: "The official relay requires a valid invite code. Enter it below to retry.",
  nameTakenNotice: "That address name is already taken. Choose another name to retry.",
  promptPublicUrl: "Enter Custom Public URL (site root)",
  promptPublicUrlHint: "e.g. https://code.example.com",
  promptTrustedProxy: "Optional: trusted proxy IP(s), comma-separated (Enter to skip/keep)",
  promptTrustedProxyHint: "e.g. 127.0.0.1",
  promptTrustedProxyClearHint: "Enter to keep current value, or '-' to clear",
  selectLanIpPrompt: "Multiple local network addresses found. Choose one to pair",
  waitingOfficialRelay: "Waiting for official encrypted relay and TLS certificate…",
  waitingSelfHostedRelay: (host) => `Waiting for self-hosted relay (${host}) and TLS certificate…`,
  waitingWebRestartLan: "Enabling LAN listener and waiting for Web to be ready…",
  waitingWebRestartPublicUrl: "Saving Public URL and waiting for Web to restart…",
  lanNoAddressError: "No reachable LAN or Tailscale IP address was found on this machine.",
  lanForegroundUnavailable:
    "Web is running in foreground mode and cannot toggle LAN dynamically. Start with `--host 0.0.0.0` or use background mode.",
  publicUrlForegroundUnavailable:
    "Web is running in foreground mode and cannot save Public URL dynamically. Pass `--public-url` on startup or use background mode.",
  restartTimeoutError: "Timed out waiting for background Web to restart. Check `codexhost status`.",
  outputHeader: "Enter these values in Add Remote Host:",
  outputUrlLabel: "  URL:   ",
  outputTokenLabel: "  Token: ",
  outputPhoneLabel: "  Phone: ",
  outputQrHint: "Scan with your phone or open the Phone link above (contains your access token):",
  outputLanHttpNote:
    "Note: LAN direct access uses unencrypted HTTP. Use it only on a trusted local network.",
  outputPublicHttpNote:
    "Note: This Public URL uses unencrypted HTTP. HTTPS is strongly recommended on public networks.",
  cancelled: "Pairing cancelled.",
};

const ES: PairMessages = {
  wizardBanner: "codexhost web pair · Asistente de vinculación remota",
  languagePrompt: "Idioma (↑↓ o 1-3 para elegir, Enter para confirmar, Esc para salir)",
  languageDefaultBadge: "[Predeterminado]",
  languageSummary: "Idioma",
  modePrompt:
    "Elige el modo de acceso remoto (↑↓ / 1-4 para seleccionar, Enter para confirmar, Esc para salir)",
  modeSummary: "Modo de acceso",
  modeOfficialLabel: "Relay oficial cifrado (recomendado)",
  modeSelfHostedLabel: "Relay autohospedado",
  modeLanLabel: "Acceso directo por LAN",
  modePublicUrlLabel: "URL pública personalizada",
  currentBadge: "[Actual]",
  recommendedBadge: "[Recomendado]",
  previewControlHost: (host) => `Host de control: ${host}`,
  previewCurrentAddress: (url) => `Dirección: ${url}`,
  previewStatusConnected: "Estado: Conectado y listo",
  previewStatusConnecting: "Estado: Conectando / emitiendo certificado TLS",
  previewStatusOff: "Estado: Apagado",
  previewOfficialNote:
    "No hace falta abrir puertos de entrada. La conexión TLS termina en este equipo, incluso desde otras redes.",
  previewOfficialSwitchNote: (customHost) =>
    `Actualmente usas un Relay autohospedado (${customHost}); se te pedirá confirmar el cambio.`,
  previewSelfHostedSaved: (host) => `Host de control guardado: ${host}`,
  previewSelfHostedUnset:
    "Aún no hay ningún nombre de host de control guardado para Relay autohospedado.",
  previewSelfHostedNote:
    "Conéctate mediante tu propio servidor Relay y dominio; presiona Enter para reutilizar un host guardado.",
  previewLanEnabled:
    "Escucha: Todas las interfaces (0.0.0.0) — listo para generar el enlace de vinculación por LAN.",
  previewLanLoopbackOnly:
    "Solo se aceptan conexiones locales (127.0.0.1). Al activar la LAN se mantienen las conexiones actuales. Web solo se reiniciará si es necesario. Las tareas del Host no se interrumpirán.",
  previewLanCandidates: (urls) => `Direcciones detectadas: ${urls.join(", ")}`,
  previewLanNoCandidates:
    "Aún no se detectaron direcciones de interfaz de red que no sean loopback.",
  previewLanHttpWarning:
    "Nota: El acceso por LAN usa HTTP sin cifrar; úsalo solo en redes de confianza.",
  previewPublicUrlSaved: (url) => `URL pública guardada: ${url}`,
  previewPublicUrlUnset: "Aún no se ha configurado una URL pública personalizada.",
  previewTrustedProxiesSaved: (proxies) =>
    `Direcciones IP de proxies de confianza guardadas: ${proxies}`,
  previewPublicUrlNote:
    "Para proxies inversos como nginx, Cloudflare Tunnel o frp. Al guardar se reinicia Web sin interrumpir las tareas del Host.",
  confirmYes: "Sí, continuar",
  confirmNo: "No, cancelar",
  confirmSwitchToOfficial: (customHost) =>
    `El Relay autohospedado (${customHost}) está activo actualmente. ¿Deshabilitarlo y cambiar al Relay oficial?`,
  confirmSwitchRelay: (currentDesc, targetHost) =>
    `Hay un Relay (${currentDesc}) activo actualmente. ¿Deshabilitarlo y cambiar a ${targetHost}?`,
  confirmEnableLan:
    "Al activar el acceso por LAN, Web escuchará en 0.0.0.0 y mantendrá las conexiones actuales. Web solo se reiniciará brevemente si es necesario. Las tareas del Host NO se interrumpirán. ¿Continuar?",
  confirmSavePublicUrl:
    "Al guardar la URL pública, Web se reiniciará (1–2 s). Las tareas del Host NO se interrumpirán. ¿Continuar?",
  relayConflictPrompt: (currentDesc, targetHost) =>
    `Ya hay otro Relay configurado (${currentDesc}). ¿Cómo debe proceder --relay ${targetHost}?`,
  relayConflictReuse: (currentDesc) => `Reutilizar configuración actual (${currentDesc})`,
  relayConflictSwitch: (targetHost) => `Deshabilitar el Relay actual y cambiar a ${targetHost}`,
  relayConflictCancel: "Cancelar",
  promptSelfHostedHost: "Ingresa el nombre de host de control del Relay autohospedado",
  promptSelfHostedHostHint: "p. ej., relay.example.com",
  invalidRelayHost:
    "Ingresa un nombre de host DNS válido sin esquema, puerto ni ruta (p. ej., relay.example.com)",
  promptInviteCode:
    "Ingresa el código de invitación del Relay oficial (déjalo en blanco para cancelar)",
  promptInviteCodeHint: "código de invitación",
  promptOfficialName:
    "Opcional: ingresa un nombre de dirección personalizado (déjalo en blanco para asignar automáticamente)",
  promptOfficialNameHint: "4 a 20 letras minúsculas o dígitos",
  promptSelfHostedName:
    "Ingresa un nuevo nombre de dirección (déjalo en blanco para asignar automáticamente)",
  promptSelfHostedNameHint: "letras minúsculas, dígitos o guiones",
  invalidOfficialName:
    "Los nombres de dirección oficiales deben tener entre 4 y 20 letras minúsculas o dígitos, o estar en blanco para asignar automáticamente",
  invalidSelfHostedName:
    "Los nombres de dirección deben usar letras minúsculas, dígitos o guiones internos, o estar en blanco para asignar automáticamente",
  inviteRequiredNotice:
    "El Relay oficial requiere un código de invitación válido. Ingrésalo abajo para reintentar.",
  nameTakenNotice: "Ese nombre de dirección ya está en uso. Elige otro nombre para reintentar.",
  promptPublicUrl: "Ingresa la URL pública personalizada (raíz del sitio)",
  promptPublicUrlHint: "p. ej., https://code.example.com",
  promptTrustedProxy:
    "Opcional: direcciones IP de proxies de confianza separadas por comas (Enter para omitir o conservar)",
  promptTrustedProxyHint: "p. ej., 127.0.0.1",
  promptTrustedProxyClearHint: "Enter para mantener el valor actual o '-' para borrarlo",
  selectLanIpPrompt: "Se encontraron varias direcciones de red local. Elige una para vincular",
  waitingOfficialRelay: "Esperando el Relay cifrado oficial y el certificado TLS…",
  waitingSelfHostedRelay: (host) =>
    `Esperando el Relay autohospedado (${host}) y el certificado TLS…`,
  waitingWebRestartLan: "Habilitando la escucha LAN y esperando a que Web esté listo…",
  waitingWebRestartPublicUrl: "Guardando la URL pública y esperando a que Web se reinicie…",
  lanNoAddressError:
    "No se encontró ninguna dirección IP de LAN o Tailscale accesible en este equipo.",
  lanForegroundUnavailable:
    "Web se está ejecutando en primer plano y no puede activar o desactivar LAN dinámicamente. Inicia con `--host 0.0.0.0` o usa el modo en segundo plano.",
  publicUrlForegroundUnavailable:
    "Web se está ejecutando en primer plano y no puede guardar la URL pública dinámicamente. Pasa `--public-url` al iniciar o usa el modo en segundo plano.",
  restartTimeoutError:
    "Se agotó el tiempo de espera para que Web en segundo plano se reinicie. Revisa `codexhost status`.",
  outputHeader: "Ingresa estos valores en Agregar Host remoto:",
  outputUrlLabel: "  URL:      ",
  outputTokenLabel: "  Token:    ",
  outputPhoneLabel: "  Teléfono: ",
  outputQrHint:
    "Escanea con tu teléfono o abre el enlace Teléfono de arriba (contiene tu token de acceso):",
  outputLanHttpNote:
    "Nota: El acceso directo por LAN usa HTTP sin cifrar. Úsalo solo en una red local de confianza.",
  outputPublicHttpNote:
    "Nota: Esta URL pública usa HTTP sin cifrar. Se recomienda encarecidamente usar HTTPS en redes públicas.",
  cancelled: "Vinculación cancelada.",
};

export function pairMessages(locale: PairLocale): PairMessages {
  return locale === "zh" ? ZH : locale === "es" ? ES : EN;
}
