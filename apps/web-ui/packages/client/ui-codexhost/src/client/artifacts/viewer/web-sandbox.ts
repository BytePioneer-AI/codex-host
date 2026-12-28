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
} from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/html-sandbox";
import type { ArtifactReadFileResult } from "@codexhost/shared-contracts/artifacts";
import { hasInlineJsxScript, isReactWebEntryPath } from "./web-jsx-transpiler.ts";
import {
  buildArtifactReactHtml,
  resolveArtifactRelativePath,
  transformInlineJsxHtml,
} from "./web-react-sandbox.ts";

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

function buildArtifactBridgeScript(
  mountGeneration: number,
  initialTheme: ArtifactWebThemeSnapshot,
): string {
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
(function installOpaqueSandboxShims(){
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

/** Inject strict CSP, host theme vars, and artifact bridge into an HTML string before bundling. */
export function injectArtifactWebHead(
  rawHtml: string,
  mountGeneration: number,
  initialTheme: ArtifactWebThemeSnapshot,
): string {
  const varsCss = serializeThemeVars(initialTheme.vars);
  const headBlock = [
    `<meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_WEB_SANDBOX_CSP}">`,
    `<style id="codexhost-artifact-theme">:root{${varsCss}}html{color-scheme:${initialTheme.colorScheme};}</style>`,
    buildArtifactBridgeScript(mountGeneration, initialTheme),
  ].join("\n");

  const headMatch = /<head[^>]*>/iu.exec(rawHtml);
  if (headMatch !== null) {
    const idx = headMatch.index + headMatch[0].length;
    return `${rawHtml.slice(0, idx)}\n${headBlock}${rawHtml.slice(idx)}`;
  }
  const htmlMatch = /<html[^>]*>/iu.exec(rawHtml);
  if (htmlMatch !== null) {
    const idx = htmlMatch.index + htmlMatch[0].length;
    return `${rawHtml.slice(0, idx)}\n<head>${headBlock}</head>${rawHtml.slice(idx)}`;
  }
  return `<!doctype html><html><head>${headBlock}</head><body>${rawHtml}</body></html>`;
}

/** Bundle a multi-file Web Artifact (HTML or offline React JSX/TSX) into an offline srcdoc. */
export async function buildArtifactWebSrcDoc(options: {
  readonly entryHtmlBytes: Uint8Array<ArrayBuffer>;
  readonly entryPath: string;
  readonly mountGeneration: number;
  readonly initialTheme: ArtifactWebThemeSnapshot;
  readonly readRelativeFile: (
    resolvedPath: string,
    signal: AbortSignal,
  ) => Promise<Uint8Array<ArrayBuffer>>;
  readonly signal: AbortSignal;
}): Promise<string> {
  const decodedEntry = decodeText(options.entryHtmlBytes);
  let rawHtml = decodedEntry;
  if (isReactWebEntryPath(options.entryPath)) {
    rawHtml = await buildArtifactReactHtml({
      entryCode: decodedEntry,
      entryPath: options.entryPath,
      readRelativeFile: options.readRelativeFile,
      signal: options.signal,
    });
  } else if (hasInlineJsxScript(decodedEntry)) {
    rawHtml = await transformInlineJsxHtml({
      html: decodedEntry,
      entryPath: options.entryPath,
      readRelativeFile: options.readRelativeFile,
      signal: options.signal,
    });
  }
  const preparedHtml = injectArtifactWebHead(
    rawHtml,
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
    const data = await options.readRelativeFile(resolved, signal);
    return {
      absolutePath: resolved,
      version: String(options.mountGeneration),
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
