export interface NetworkProxyMessages {
  readonly sectionTitle: string;
  readonly addressTitle: string;
  readonly addressDescription: string;
  readonly addressInvalid: string;
  readonly helpLabel: string;
  readonly helpLines: readonly string[];
  readonly bypassTitle: string;
  readonly bypassDescription: string;
  readonly bypassInvalid: string;
  readonly save: string;
  readonly saved: string;
  readonly cleared: string;
  readonly applied: (url: string) => string;
  readonly bypassPending: (url: string) => string;
  readonly notApplied: string;
  readonly stillApplied: (url: string) => string;
  readonly effectiveApp: (url: string) => string;
  readonly effectiveSystem: (url: string | null | undefined) => string;
  readonly effectiveEnv: (url: string | null | undefined) => string;
  readonly effectiveDirect: string;
  readonly failed: string;
}

export const networkProxyEnglish: NetworkProxyMessages = {
  sectionTitle: "Network proxy",
  addressTitle: "Proxy address",
  addressDescription:
    "Used by CodexHost and the Harnesses it starts. Leave empty for no custom proxy.",
  addressInvalid:
    "Enter http://host:port or https://host:port. SOCKS and credentials are not supported.",
  helpLabel: "About the network proxy",
  helpLines: [
    "Other apps and the system proxy are not changed.",
    "Without a custom proxy, CodexHost follows proxy environment variables, then the macOS or Windows system proxy.",
    "Proxy variables set before CodexHost starts, such as HTTPS_PROXY, take priority over this setting.",
    "For a SOCKS proxy, enter the HTTP or mixed port of the same proxy app.",
    "Tools that ignore proxy environment variables still connect directly.",
  ],
  bypassTitle: "Bypass list",
  bypassDescription:
    "Hosts to reach directly, separated by commas. This computer is always included.",
  bypassInvalid: "Use host names or IP addresses separated by commas, such as *.corp.example.",
  save: "Save",
  saved: "Saved. Restart CodexHost to apply.",
  cleared: "Custom proxy cleared. Restart CodexHost to apply.",
  applied: (url) => `In use: ${url}`,
  bypassPending: (url) => `In use: ${url}. Restart CodexHost to apply the new bypass list.`,
  notApplied: "Not in use. Restart CodexHost, or check for proxy environment variables.",
  stillApplied: (url) => `Still using ${url} until CodexHost restarts.`,
  effectiveApp: (url) => `Active: Custom proxy (${url})`,
  effectiveSystem: (url) => (url ? `Active: System proxy (${url})` : "Active: System proxy"),
  effectiveEnv: (url) => (url ? `Active: Environment (${url})` : "Active: Environment"),
  effectiveDirect: "Active: Direct",
  failed: "Could not load or save the network proxy.",
};

export const networkProxyChinese: NetworkProxyMessages = {
  sectionTitle: "网络代理",
  addressTitle: "代理地址",
  addressDescription: "用于 CodexHost 及其启动的 Harness，留空则不使用自定义代理。",
  addressInvalid: "请填写 http://主机:端口 或 https://主机:端口，不支持 SOCKS 和账号密码。",
  helpLabel: "网络代理说明",
  helpLines: [
    "不修改系统代理，也不影响其他软件。",
    "未设置自定义代理时，依次沿用代理环境变量和 macOS／Windows 系统代理。",
    "启动 CodexHost 前已设置的代理环境变量（如 HTTPS_PROXY）优先于此设置。",
    "使用 SOCKS 代理时，请填写同一代理软件的 HTTP 或混合端口。",
    "不读取代理环境变量的工具仍会直连。",
  ],
  bypassTitle: "绕过名单",
  bypassDescription: "直接连接的主机，用逗号分隔；本机地址始终直连。",
  bypassInvalid: "请填写用逗号分隔的域名或 IP，例如 *.corp.example。",
  save: "保存",
  saved: "已保存，重启 CodexHost 后生效。",
  cleared: "已清除自定义代理，重启 CodexHost 后生效。",
  applied: (url) => `正在使用：${url}`,
  bypassPending: (url) => `正在使用：${url}。新的绕过名单在重启 CodexHost 后生效。`,
  notApplied: "尚未使用。请重启 CodexHost，或检查是否设置了代理环境变量。",
  stillApplied: (url) => `重启 CodexHost 前仍在使用 ${url}。`,
  effectiveApp: (url) => `当前生效：自定义代理（${url}）`,
  effectiveSystem: (url) => (url ? `当前生效：系统代理（${url}）` : "当前生效：系统代理"),
  effectiveEnv: (url) => (url ? `当前生效：环境变量（${url}）` : "当前生效：环境变量"),
  effectiveDirect: "当前生效：直连",
  failed: "无法读取或保存网络代理设置。",
};
