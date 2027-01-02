/**
 * Strict offline Web Artifact sandbox builder (`sandbox="allow-scripts"`, no `allow-same-origin`).
 * - Reuses `packHtml` + `createHtmlDocument` from `ui-sidebar-documentpreview/html-sandbox`
 * - Injects static CSP (`connect-src 'none'; worker-src 'none'; form-action 'none'`)
 * - Injects host `--dsw-*` theme snapshot and supports live `postMessage` theme hot-sync
 * - Validates incoming `postMessage` strictly by source, `origin === "null"`, `mountGeneration`, and allowlist
 */
import {
  createHtmlDocument,
  decodeText,
  packHtml,
  type ReadHtmlRelative,
} from "./web-html-pack.ts";
import {
  hasInlineJsxScript,
  isReactWebEntryPath,
  type ArtifactReadFileResult,
} from "@codexhost/shared-contracts/artifacts";
import { resolveArtifactRelativePath } from "./web-artifact-path.ts";

export { resolveArtifactRelativePath };

export const ARTIFACT_WEB_HOST_CHANNEL = "codexhost-artifact-host";
export const ARTIFACT_WEB_FRAME_CHANNEL = "codexhost-artifact-frame";

export const ARTIFACT_WEB_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data: blob:; media-src data: blob:; connect-src 'none'; worker-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none';";

const THEME_TOKENS = [
  "--dsw-alias-bg-base",
  "--dsw-alias-bg-layer-1",
  "--dsw-alias-bg-layer-2",
  "--dsw-alias-label-primary",
  "--dsw-alias-label-secondary",
  "--dsw-alias-label-tertiary",
  "--dsw-alias-border-l1",
  "--dsw-alias-border-l2",
  "--dsw-alias-brand-primary",
  "--dsw-alias-link",
  "--dsw-font-family",
  "--dsw-font-mono",
  "--dsw-radius-xs",
  "--dsw-radius-sm",
  "--dsw-radius-md",
  "--dsw-radius-lg",
] as const;

export interface ArtifactWebThemeSnapshot {
  readonly colorScheme: "light" | "dark";
  readonly vars: Readonly<Record<string, string>>;
}

export interface ArtifactWebPickPayload {
  readonly selector: string;
  readonly tagName: string;
  readonly textExcerpt: string;
  readonly rectRatio: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  };
}

export type ArtifactWebFrameMessage =
  | { readonly type: "ready" }
  | { readonly type: "pick"; readonly pick: ArtifactWebPickPayload }
  | { readonly type: "error"; readonly message: string; readonly line?: number | undefined };

export function readArtifactHostTheme(): ArtifactWebThemeSnapshot {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return { colorScheme: "light", vars: {} };
  }
  const body = document.body;
  const root = document.documentElement;
  const colorScheme: "light" | "dark" = body?.hasAttribute("data-ds-dark-theme") ? "dark" : "light";
  const bodyStyle = body ? window.getComputedStyle(body) : null;
  const rootStyle = root ? window.getComputedStyle(root) : null;
  const vars: Record<string, string> = {};
  for (const token of THEME_TOKENS) {
    const val =
      bodyStyle?.getPropertyValue(token).trim() || rootStyle?.getPropertyValue(token).trim() || "";
    if (val) vars[token] = val;
  }
  return { colorScheme, vars };
}

export function decodeArtifactFileBytes(result: ArtifactReadFileResult): Uint8Array<ArrayBuffer> {
  if (result.encoding === "base64") {
    const binary = atob(result.content);
    const buf = new ArrayBuffer(binary.length);
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  const encoded = new TextEncoder().encode(result.content);
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  copy.set(encoded);
  return copy;
}

function escapeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function serializeThemeVars(vars: Readonly<Record<string, string>>): string {
  return Object.entries(vars)
    .filter(([k]) => k.startsWith("--"))
    .map(([k, v]) => `${k}:${v.replaceAll("</style", "<\\/style")};`)
    .join("");
}

const OPAQUE_SANDBOX_SHIMS = `(function installOpaqueSandboxShims(){
  try{
    var hp=window.History&&window.History.prototype;
    ["pushState","replaceState"].forEach(function(m){
      var orig=hp&&hp[m];
      if(typeof orig!=="function")return;
      hp[m]=function(state,title){
        try{return orig.apply(this,arguments);}
        catch(err){
          if(err&&err.name==="SecurityError"){
            try{return orig.call(this,state,title);}catch(_){}
            return;
          }
          throw err;
        }
      };
    });
  }catch(_){}
  function makeMemStorage(){
    var map=Object.create(null);
    return {
      get length(){return Object.keys(map).length;},
      key:function(i){var ks=Object.keys(map);return i>=0&&i<ks.length?ks[i]:null;},
      getItem:function(k){k=String(k);return Object.prototype.hasOwnProperty.call(map,k)?map[k]:null;},
      setItem:function(k,v){map[String(k)]=String(v);},
      removeItem:function(k){delete map[String(k)];},
      clear:function(){map=Object.create(null);}
    };
  }
  ["localStorage","sessionStorage"].forEach(function(name){
    try{void window[name];}
    catch(_){
      try{Object.defineProperty(window,name,{configurable:true,enumerable:true,value:makeMemStorage()});}
      catch(__){}
    }
  });
  try{void document.cookie;}
  catch(_){
    try{
      var cookies=Object.create(null);
      Object.defineProperty(document,"cookie",{
        configurable:true,
        enumerable:true,
        get:function(){return Object.keys(cookies).map(function(k){return k+"="+cookies[k];}).join("; ");},
        set:function(v){
          var pair=String(v||"").split(";")[0]||"";
          var eq=pair.indexOf("=");
          if(eq>0){cookies[pair.slice(0,eq).trim()]=pair.slice(eq+1).trim();}
        }
      });
    }catch(__){}
  }
})();
`;

function buildArtifactBridgeScript(
  mountGeneration: number | null,
  initialTheme: ArtifactWebThemeSnapshot,
): string {
  if (mountGeneration === null) {
    return `<script>${OPAQUE_SANDBOX_SHIMS}document.documentElement.setAttribute("data-theme",${escapeInlineJson(initialTheme.colorScheme)});</script>`;
  }
  const cfg = escapeInlineJson({
    hostChannel: ARTIFACT_WEB_HOST_CHANNEL,
    frameChannel: ARTIFACT_WEB_FRAME_CHANNEL,
    mountGeneration,
    initialTheme,
  });
  return `<script>(function(){
var cfg=${cfg};
var pickMode=false;
var hoverBox=null;
${OPAQUE_SANDBOX_SHIMS}
function post(type,extra){
  try{
    var msg={channel:cfg.frameChannel,mountGeneration:cfg.mountGeneration,type:type};
    if(extra){for(var k in extra){if(Object.prototype.hasOwnProperty.call(extra,k))msg[k]=extra[k];}}
    window.parent.postMessage(msg,"*");
  }catch(_){}
}
function applyTheme(t){
  if(!t||typeof t!=="object")return;
  var r=document.documentElement;
  if(!r)return;
  if(t.colorScheme==="dark"||t.colorScheme==="light"){
    r.style.colorScheme=t.colorScheme;
    r.setAttribute("data-theme",t.colorScheme);
  }
  if(t.vars&&typeof t.vars==="object"){
    for(var n in t.vars){
      if(Object.prototype.hasOwnProperty.call(t.vars,n)&&n.indexOf("--")===0){
        r.style.setProperty(n,String(t.vars[n]));
      }
    }
  }
}
function ensureBox(){
  if(hoverBox&&hoverBox.isConnected)return hoverBox;
  hoverBox=document.createElement("div");
  hoverBox.setAttribute("data-codexhost-pick-box","1");
  hoverBox.style.cssText="position:fixed;pointer-events:none;z-index:2147483647;border:2px solid var(--dsw-alias-brand-primary,currentColor);background:color-mix(in srgb,var(--dsw-alias-brand-primary,currentColor) 10%,transparent);border-radius:var(--dsw-radius-xs);display:none;";
  (document.body||document.documentElement).appendChild(hoverBox);
  return hoverBox;
}
function hideBox(){if(hoverBox)hoverBox.style.display="none";}
function buildSelector(el){
  if(!el||el.nodeType!==1)return "";
  if(el.id)return "#"+el.id;
  var parts=[];
  var cur=el;
  while(cur&&cur.nodeType===1&&parts.length<4){
    var tag=cur.tagName.toLowerCase();
    if(cur.id){parts.unshift("#"+cur.id);break;}
    var cls=typeof cur.className==="string"?cur.className.trim().split(/\\s+/).filter(Boolean).slice(0,2):[];
    parts.unshift(cls.length?tag+"."+cls.join("."):tag);
    cur=cur.parentElement;
  }
  return parts.join(" > ");
}
window.__codexhostReportError=function(msg){
  post("error",{message:String(msg||"Runtime error").slice(0,400)});
};
window.addEventListener("error",function(e){
  post("error",{message:String(e.message||"Script error").slice(0,400),line:typeof e.lineno==="number"?e.lineno:undefined});
});
window.addEventListener("unhandledrejection",function(e){
  var reason=e&&e.reason;
  var msg=reason&&reason.message?reason.message:String(reason||"Unhandled promise rejection");
  post("error",{message:String(msg).slice(0,400)});
});
window.addEventListener("message",function(e){
  var d=e&&e.data;
  if(!d||typeof d!=="object")return;
  if(d.channel!==cfg.hostChannel||d.mountGeneration!==cfg.mountGeneration)return;
  if(d.type==="theme"){applyTheme(d.theme);}
  else if(d.type==="pickMode"){pickMode=Boolean(d.enabled);if(!pickMode)hideBox();}
});
document.addEventListener("pointermove",function(e){
  if(!pickMode)return;
  var el=document.elementFromPoint(e.clientX,e.clientY);
  if(!el||el===hoverBox||el===document.documentElement||el===document.body){hideBox();return;}
  var r=el.getBoundingClientRect();
  var b=ensureBox();
  b.style.display="block";
  b.style.left=r.left+"px";b.style.top=r.top+"px";b.style.width=r.width+"px";b.style.height=r.height+"px";
},true);
document.addEventListener("click",function(e){
  if(!pickMode)return;
  e.preventDefault();e.stopPropagation();
  var el=document.elementFromPoint(e.clientX,e.clientY);
  if(!el||el===hoverBox)return;
  var r=el.getBoundingClientRect();
  var vw=Math.max(1,window.innerWidth||1);
  var vh=Math.max(1,window.innerHeight||1);
  post("pick",{
    selector:buildSelector(el).slice(0,180),
    tagName:(el.tagName||"").toLowerCase(),
    textExcerpt:String(el.textContent||"").replace(/\\s+/g," ").trim().slice(0,120),
    rectRatio:{
      x:Math.max(0,Math.min(1,r.left/vw)),
      y:Math.max(0,Math.min(1,r.top/vh)),
      w:Math.max(0,Math.min(1,r.width/vw)),
      h:Math.max(0,Math.min(1,r.height/vh))
    }
  });
},true);
function notifyReady(){applyTheme(cfg.initialTheme);post("ready",{});}
if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",notifyReady,{once:true});}
else{notifyReady();}
})();</script>`;
}

/**
 * Scan HTML outside comments, declarations, processing instructions, and raw-text elements
 * (`script`, `style`, `textarea`, `title`) to locate the insertion index immediately after
 * the first real `<tagName ...>` opening tag.
 */
function findRealOpenTagEndIndex(html: string, targetTag: "head" | "html"): number {
  const len = html.length;
  let i = 0;
  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt < 0) return -1;
    if (html.startsWith("<!--", lt)) {
      const close = html.indexOf("-->", lt + 4);
      if (close < 0) return -1;
      i = close + 3;
      continue;
    }
    if (html.startsWith("<![CDATA[", lt)) {
      const close = html.indexOf("]]>", lt + 9);
      if (close < 0) return -1;
      i = close + 3;
      continue;
    }
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const gt = html.indexOf(">", lt + 2);
      if (gt < 0) return -1;
      i = gt + 1;
      continue;
    }
    let j = lt + 1;
    const isClosing = html[j] === "/";
    if (isClosing) j += 1;
    const nameStart = j;
    while (j < len && /[a-zA-Z0-9:-]/u.test(html[j]!)) j += 1;
    const tagName = html.slice(nameStart, j).toLowerCase();
    if (tagName.length === 0) {
      i = lt + 1;
      continue;
    }
    // Advance past tag attributes respecting quoted values.
    let quote: string | null = null;
    while (j < len) {
      const ch = html[j]!;
      if (quote !== null) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      j += 1;
    }
    if (j >= len) return -1;
    const tagEnd = j + 1;
    if (!isClosing && tagName === targetTag) {
      return tagEnd;
    }
    if (
      !isClosing &&
      (tagName === "script" || tagName === "style" || tagName === "textarea" || tagName === "title")
    ) {
      const closeRe = new RegExp(`</${tagName}\\s*>`, "iu");
      const rest = html.slice(tagEnd);
      const closeMatch = closeRe.exec(rest);
      if (closeMatch === null) return -1;
      i = tagEnd + closeMatch.index + closeMatch[0].length;
      continue;
    }
    i = tagEnd;
  }
  return -1;
}

/** Inject strict CSP, host theme vars, and artifact bridge into an HTML string before bundling. */
export function injectArtifactWebHead(
  rawHtml: string,
  mountGeneration: number | null,
  initialTheme: ArtifactWebThemeSnapshot,
): string {
  const varsCss = serializeThemeVars(initialTheme.vars);
  const headBlock = [
    `<meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_WEB_SANDBOX_CSP}">`,
    `<style id="codexhost-artifact-theme">:root{${varsCss}}html{color-scheme:${initialTheme.colorScheme};}</style>`,
    buildArtifactBridgeScript(mountGeneration, initialTheme),
  ].join("\n");

  const headEnd = findRealOpenTagEndIndex(rawHtml, "head");
  if (headEnd >= 0) {
    return `${rawHtml.slice(0, headEnd)}\n${headBlock}${rawHtml.slice(headEnd)}`;
  }
  const htmlEnd = findRealOpenTagEndIndex(rawHtml, "html");
  if (htmlEnd >= 0) {
    return `${rawHtml.slice(0, htmlEnd)}\n<head>${headBlock}</head>${rawHtml.slice(htmlEnd)}`;
  }
  return `<!doctype html><html><head>${headBlock}</head><body>${rawHtml}</body></html>`;
}

const MAX_INLINE_MEDIA_TOTAL_BYTES = 12 * 1024 * 1024;
const INLINE_MEDIA_MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
};

function inferInlineMediaMime(resolvedPath: string): string | null {
  const dot = resolvedPath.lastIndexOf(".");
  if (dot < 0 || dot === resolvedPath.length - 1) return null;
  const ext = resolvedPath.slice(dot + 1).toLowerCase();
  return INLINE_MEDIA_MIME_BY_EXT[ext] ?? null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunk) {
    const slice = bytes.subarray(i, Math.min(i + chunk, bytes.byteLength));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

interface InlineMediaContext {
  readonly readRelativeFile: (
    resolvedPath: string,
    signal: AbortSignal,
  ) => Promise<Uint8Array<ArrayBuffer>>;
  readonly signal: AbortSignal;
  readonly standalone: boolean;
  readonly cache: Map<string, string | null>;
  remainingBytes: number;
}

async function resolveAssetAsDataUrl(
  basePath: string,
  reference: string,
  ctx: InlineMediaContext,
): Promise<string | null> {
  const resolved = resolveArtifactRelativePath(basePath, reference);
  if (resolved === null) return null;
  const mime = inferInlineMediaMime(resolved);
  if (mime === null) return null;
  if (ctx.cache.has(resolved)) return ctx.cache.get(resolved) ?? null;
  try {
    const bytes = await ctx.readRelativeFile(resolved, ctx.signal);
    if (bytes.byteLength > ctx.remainingBytes) {
      throw new Error(`Web artifact media exceeds its byte limit: ${resolved}`);
    }
    ctx.remainingBytes -= bytes.byteLength;
    const dataUrl = `data:${mime};base64,${bytesToBase64(bytes)}`;
    ctx.cache.set(resolved, dataUrl);
    return dataUrl;
  } catch (error) {
    if (ctx.standalone) throw error;
    ctx.cache.set(resolved, null);
    return null;
  }
}

async function inlineCssRelativeUrls(
  css: string,
  basePath: string,
  ctx: InlineMediaContext,
): Promise<string> {
  const urlRe = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s"']+))\s*\)/giu;
  const matches = [...css.matchAll(urlRe)];
  if (matches.length === 0) return css;
  let out = "";
  let cursor = 0;
  for (const match of matches) {
    const idx = match.index ?? 0;
    const ref = match[1] ?? match[2] ?? match[3] ?? "";
    out += css.slice(cursor, idx);
    const dataUrl = await resolveAssetAsDataUrl(basePath, ref, ctx);
    out += dataUrl !== null ? `url("${dataUrl}")` : match[0];
    cursor = idx + match[0].length;
  }
  out += css.slice(cursor);
  return out;
}

async function inlineHtmlRelativeMedia(
  html: string,
  entryPath: string,
  ctx: InlineMediaContext,
): Promise<string> {
  // Inline CSS url(...) inside <style>...</style> blocks.
  const styleBlockRe = /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/giu;
  let working = "";
  let cursor = 0;
  for (const match of html.matchAll(styleBlockRe)) {
    const idx = match.index ?? 0;
    working += html.slice(cursor, idx);
    const inlinedCss = await inlineCssRelativeUrls(match[2] ?? "", entryPath, ctx);
    working += `${match[1]}${inlinedCss}${match[3]}`;
    cursor = idx + match[0].length;
  }
  working += html.slice(cursor);

  // Inline relative src/poster/href on media/image/icon tags and inline style="...url(...)...".
  const mediaTagRe =
    /(<(?:img|source|audio|video)\b[^>]*?\b(?:src|poster)\s*=\s*)(?:"([^"]+)"|'([^']+)')/giu;
  let result = "";
  cursor = 0;
  for (const match of working.matchAll(mediaTagRe)) {
    const idx = match.index ?? 0;
    const prefix = match[1]!;
    const ref = match[2] ?? match[3] ?? "";
    const quote = match[2] !== undefined ? '"' : "'";
    result += working.slice(cursor, idx);
    const dataUrl = await resolveAssetAsDataUrl(entryPath, ref, ctx);
    result += dataUrl !== null ? `${prefix}${quote}${dataUrl}${quote}` : match[0];
    cursor = idx + match[0].length;
  }
  result += working.slice(cursor);

  const inlineStyleAttrRe = /(\bstyle\s*=\s*)(?:"([^"]*url\([^"]*)"|'([^']*url\([^']*)')/giu;
  let finalHtml = "";
  cursor = 0;
  for (const match of result.matchAll(inlineStyleAttrRe)) {
    const idx = match.index ?? 0;
    const prefix = match[1]!;
    const styleBody = match[2] ?? match[3] ?? "";
    const quote = match[2] !== undefined ? '"' : "'";
    finalHtml += result.slice(cursor, idx);
    const inlinedStyle = await inlineCssRelativeUrls(styleBody, entryPath, ctx);
    finalHtml += `${prefix}${quote}${inlinedStyle}${quote}`;
    cursor = idx + match[0].length;
  }
  finalHtml += result.slice(cursor);
  return finalHtml;
}

/** Bundle a multi-file Web Artifact (HTML or offline React JSX/TSX) into an offline srcdoc. */
export async function buildArtifactWebSrcDoc(options: {
  readonly entryHtmlBytes: Uint8Array<ArrayBuffer>;
  readonly entryPath: string;
  /** Standalone downloads have no parent Host to communicate with. */
  readonly mountGeneration: number | null;
  readonly initialTheme: ArtifactWebThemeSnapshot;
  readonly readRelativeFile: (
    resolvedPath: string,
    signal: AbortSignal,
  ) => Promise<Uint8Array<ArrayBuffer>>;
  readonly signal: AbortSignal;
}): Promise<string> {
  const decodedEntry = decodeText(options.entryHtmlBytes);
  const reader = {
    readRelativeFile: options.readRelativeFile,
    signal: options.signal,
    standalone: options.mountGeneration === null,
  };
  let rawHtml = decodedEntry;
  if (isReactWebEntryPath(options.entryPath)) {
    const { buildArtifactReactHtml } = await import("./web-react-sandbox.ts");
    rawHtml = await buildArtifactReactHtml({
      ...reader,
      entryCode: decodedEntry,
      entryPath: options.entryPath,
    });
  } else if (hasInlineJsxScript(decodedEntry)) {
    const { transformInlineJsxHtml } = await import("./web-react-sandbox.ts");
    rawHtml = await transformInlineJsxHtml({
      ...reader,
      html: decodedEntry,
      entryPath: options.entryPath,
    });
  }
  const mediaCtx: InlineMediaContext = {
    ...reader,
    cache: new Map(),
    remainingBytes: MAX_INLINE_MEDIA_TOTAL_BYTES,
  };
  const htmlWithInlinedMedia = await inlineHtmlRelativeMedia(rawHtml, options.entryPath, mediaCtx);
  const preparedHtml = injectArtifactWebHead(
    htmlWithInlinedMedia,
    options.mountGeneration,
    options.initialTheme,
  );
  const preparedEncoded = new TextEncoder().encode(preparedHtml);
  const preparedBytes = new Uint8Array(new ArrayBuffer(preparedEncoded.byteLength));
  preparedBytes.set(preparedEncoded);

  const readRelative: ReadHtmlRelative = async (reference, signal) => {
    const resolved = resolveArtifactRelativePath(options.entryPath, reference);
    if (resolved === null) {
      throw new Error(`Unsafe web artifact relative path: ${reference}`);
    }
    let data = await options.readRelativeFile(resolved, signal);
    if (resolved.toLowerCase().endsWith(".css")) {
      const cssText = decodeText(data);
      const rewrittenCss = await inlineCssRelativeUrls(cssText, resolved, mediaCtx);
      if (rewrittenCss !== cssText) {
        const encoded = new TextEncoder().encode(rewrittenCss);
        const buf = new Uint8Array(new ArrayBuffer(encoded.byteLength));
        buf.set(encoded);
        data = buf;
      }
    }
    return {
      absolutePath: resolved,
      version: String(options.mountGeneration ?? "offline"),
      bytes: data.byteLength,
      offset: 0,
      data,
      eof: true,
    };
  };

  const bundle = await packHtml(preparedBytes, readRelative, options.signal);
  return createHtmlDocument(bundle);
}

/** Strictly validate an incoming MessageEvent from the sandboxed Web Artifact iframe. */
export function parseArtifactWebFrameMessage(
  event: MessageEvent,
  expectedWindow: Window | null,
  expectedMountGeneration: number,
): ArtifactWebFrameMessage | null {
  if (expectedWindow === null || event.source !== expectedWindow) return null;
  if (event.origin !== "null") return null;
  const data: unknown = event.data;
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  if (record.channel !== ARTIFACT_WEB_FRAME_CHANNEL) return null;
  if (record.mountGeneration !== expectedMountGeneration) return null;

  switch (record.type) {
    case "ready":
      return { type: "ready" };
    case "error":
      return {
        type: "error",
        message:
          typeof record.message === "string" ? record.message.slice(0, 400) : "Runtime error",
        ...(typeof record.line === "number" && Number.isFinite(record.line)
          ? { line: record.line }
          : {}),
      };
    case "pick": {
      const rect = record.rectRatio as Record<string, unknown> | undefined;
      if (
        typeof record.selector !== "string" ||
        typeof record.tagName !== "string" ||
        typeof rect !== "object" ||
        rect === null ||
        typeof rect.x !== "number" ||
        typeof rect.y !== "number" ||
        typeof rect.w !== "number" ||
        typeof rect.h !== "number"
      ) {
        return null;
      }
      return {
        type: "pick",
        pick: {
          selector: record.selector.slice(0, 180),
          tagName: record.tagName.slice(0, 40),
          textExcerpt:
            typeof record.textExcerpt === "string" ? record.textExcerpt.slice(0, 120) : "",
          rectRatio: {
            x: Math.max(0, Math.min(1, rect.x)),
            y: Math.max(0, Math.min(1, rect.y)),
            w: Math.max(0, Math.min(1, rect.w)),
            h: Math.max(0, Math.min(1, rect.h)),
          },
        },
      };
    }
    default:
      return null;
  }
}
