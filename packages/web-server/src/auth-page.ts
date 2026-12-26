/** Sign-in document and the inline scripts that turn a `#token=` link into a sign-in. */
import type { IncomingMessage } from "node:http";
import { isLocalConnection } from "./request-trust.ts";

const COPY = {
  en: {
    lang: "en",
    prompt: "Enter the access token. Copy it on your computer in Settings → Connect devices.",
    placeholder: "Access token",
    submit: "Continue",
    invalid: "That access token is not valid.",
    limited: "Too many attempts. Try again in a minute.",
    expired:
      "This sign-in is no longer valid. The token may have been regenerated: scan the new QR code or enter it.",
    pairingHint:
      "A local token only works through a direct connection to the Web service on its original local port. For LAN access or an SSH forward to another port, run codexhost web pair on the host to get a remote access token.",
    unreachable: "Could not reach the server. Try again.",
  },
  es: {
    lang: "es",
    prompt:
      "Ingresa el token de acceso. Puedes copiarlo en tu equipo, en Configuración → Acceso remoto.",
    placeholder: "Token de acceso",
    submit: "Continuar",
    invalid: "El token de acceso no es válido.",
    limited: "Demasiados intentos. Vuelve a intentarlo en un minuto.",
    expired:
      "La sesión ya no es válida. Es posible que se haya generado otro token. Escanea el nuevo código QR o ingresa el nuevo token.",
    pairingHint:
      "El token local solo funciona si te conectas directamente al puerto local original del servicio web. Para acceder por LAN o mediante un túnel SSH a otro puerto, ejecuta codexhost web pair en el Host para obtener un token de acceso remoto.",
    unreachable: "No se pudo conectar con el servidor. Inténtalo de nuevo.",
  },
  zh: {
    lang: "zh-CN",
    prompt: "请输入访问令牌。可在电脑上的“设置 → 连接设备”中复制。",
    placeholder: "访问令牌",
    submit: "继续",
    invalid: "访问令牌无效。",
    limited: "尝试次数过多，请一分钟后再试。",
    expired: "登录已失效，令牌可能已重新生成。请重新扫码或输入新令牌。",
    pairingHint:
      "本机令牌仅适用于直连 Web 服务的本机监听端口。通过局域网或 SSH 转发到其他端口访问时，请在运行 Web 的主机上执行 codexhost web pair 获取远程访问令牌。",
    unreachable: "无法连接服务器，请重试。",
  },
} as const;

export type SignInNotice = "invalid" | "limited" | "expired";

function copyFor(request: IncomingMessage): (typeof COPY)[keyof typeof COPY] {
  if (/^\s*es\b/iu.test(request.headers["accept-language"] ?? "")) return COPY.es;
  return /^\s*zh\b/iu.test(request.headers["accept-language"] ?? "") ? COPY.zh : COPY.en;
}

export function remotePairingHint(request: IncomingMessage): string | undefined {
  return isLocalConnection(request) ? undefined : copyFor(request).pairingHint;
}

const RETURN_TARGET_STORAGE_KEY = "codexhost.computerSwitcher.returnTarget.v1";

/**
 * Helper snippet inlined into auth landing scripts to capture an optional credential-free
 * `return` origin from a `#token=...&return=...` switch link into `sessionStorage`.
 */
const SAVE_RETURN_TARGET_FN = `const saveReturn=(p)=>{try{const raw=p.get("return");if(!raw)return false;const r=new URL(raw);if((r.protocol!=="http:"&&r.protocol!=="https:")||r.username||r.password||r.origin===location.origin)return false;const name=(p.get("returnName")||"").trim().slice(0,120);const platform=(p.get("returnPlatform")||"").trim().slice(0,64);const key=${JSON.stringify(RETURN_TARGET_STORAGE_KEY)};const next=JSON.stringify({origin:r.origin,...(name?{name}:{}),...(platform?{platform}:{})});if(sessionStorage.getItem(key)===next)return false;sessionStorage.setItem(key,next);return true}catch{return false}};`;

/**
 * Runs first in the app document: another token's link switches this browser to that token. A link
 * opened in a tab already showing this page only changes the fragment, so that is watched as well.
 */
export const SWITCH_TOKEN_SCRIPT = `<script>(()=>{${SAVE_RETURN_TARGET_FN}const take=(fromHash)=>{const u=new URL(location.href);if(!u.hash.startsWith("#token="))return;const p=new URLSearchParams(u.hash.slice(1));const token=p.get("token");const returnChanged=saveReturn(p);u.hash="";history.replaceState(null,"",u.href);fetch("api/auth/login",{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify({token})}).then(r=>r.ok?r.json().then(d=>{if(!d||!d.unchanged||(fromHash&&returnChanged))location.reload()},()=>location.reload()):undefined).catch(()=>{})};addEventListener("hashchange",()=>take(true));take(false)})();</script>`;

export function signInDocument(request: IncomingMessage, notice?: SignInNotice): string {
  const copy = copyFor(request);
  const pairingHint = remotePairingHint(request);
  const invalid = pairingHint ? `${copy.invalid} ${pairingHint}` : copy.invalid;
  let noticeText = notice === undefined ? "" : copy[notice];
  if (notice !== undefined && notice !== "limited" && pairingHint) noticeText += ` ${pairingHint}`;
  const messages = JSON.stringify({
    invalid,
    limited: copy.limited,
    unreachable: copy.unreachable,
  });
  return `<!doctype html>
<html lang="${copy.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="CodexHost">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#151517" media="(prefers-color-scheme: dark)">
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
<link rel="icon" href="/favicon.ico" sizes="any">
<title>CodexHost</title>
<style>
:root{color-scheme:light dark;--bg:#fff;--fg:#151517;--muted:#6b6b72;--line:#e3e3e8;--accent:#151517;--accent-fg:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#151517;--fg:#f2f2f5;--muted:#9a9aa3;--line:#2c2c31;--accent:#f2f2f5;--accent-fg:#151517}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
main{width:min(360px,calc(100vw - 32px))}
h1{font-size:22px;margin:0 0 6px}
p{color:var(--muted);margin:0 0 20px}
input{box-sizing:border-box;width:100%;padding:12px 14px;border:1px solid var(--line);border-radius:12px;background:transparent;color:inherit;font:inherit}
button{margin-top:12px;width:100%;padding:12px;border:0;border-radius:12px;background:var(--accent);color:var(--accent-fg);font:inherit;font-weight:600}
.err{color:#d92d20}
</style></head>
<body><main>
<h1>CodexHost</h1>
<p>${copy.prompt}</p>
<p id="error" class="err" role="alert"${notice === undefined ? " hidden" : ""}>${noticeText}</p>
<form id="form"><input id="token" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="${copy.placeholder}" aria-label="${copy.placeholder}" autofocus><button type="submit">${copy.submit}</button></form>
</main>
<script>(()=>{
const messages=${messages};
const error=document.getElementById("error");
const show=(text)=>{error.textContent=text;error.hidden=false};
const url=new URL(location.href);
url.hash="";url.searchParams.delete("token");
const signIn=async(token)=>{
  try{
    const response=await fetch("api/auth/login",{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify({token})});
    if(response.ok){location.replace(url.href);return}
    show(response.status===429?messages.limited:messages.invalid);
  }catch{show(messages.unreachable)}
};
document.getElementById("form").addEventListener("submit",(event)=>{
  event.preventDefault();
  const token=document.getElementById("token").value.trim();
  if(token!=="")void signIn(token);
});
const take=()=>{
  ${SAVE_RETURN_TARGET_FN}
  const params=location.hash.startsWith("#token=")?new URLSearchParams(location.hash.slice(1)):null;
  const linked=params?params.get("token"):null;
  if(params)saveReturn(params);
  history.replaceState(null,"",url.href);
  if(linked)void signIn(linked);
};
addEventListener("hashchange",take);
take();
})();</script>
</body></html>`;
}
