/** Build local downloads without publishing, persisting a new version, or executing artifact markup. */
import { renderMermaid, type MermaidImage } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  buildPassiveSvgImage,
  isSvgDiagramPath,
  readIsDarkTheme,
} from "../viewer/diagram-utils.ts";
import {
  isExcalidrawPath,
  parseExcalidrawScene,
  renderExcalidrawToSvgString,
} from "../viewer/excalidraw-scene.ts";
import { encodeBytes } from "../viewer/web-html-pack.ts";

export async function exportDiagramImage(
  content: string,
  entryPath: string,
  mediaType?: string,
): Promise<MermaidImage> {
  const dark = readIsDarkTheme();
  let svg = content;
  if (isExcalidrawPath(entryPath, mediaType)) {
    const parsed = parseExcalidrawScene(content);
    if (!parsed.ok) throw new Error("Invalid Excalidraw scene");
    svg = renderExcalidrawToSvgString(parsed.scene, { dark, padding: 40, includeBackground: true });
  } else if (!isSvgDiagramPath(entryPath, mediaType)) {
    // The renderer caches by source and theme, including while switching versions.
    return renderMermaid(content, dark);
  }
  const image = buildPassiveSvgImage(svg);
  if (!image) throw new Error("Invalid SVG");
  return image;
}

/** Keep the same opaque origin as the in-app preview, including when opened from file://. */
export function standalonePage(
  title: string,
  content: { srcDoc: string } | { image: MermaidImage },
): string {
  const doc = document.implementation.createHTMLDocument(title);
  doc.documentElement.lang = document.documentElement.lang || "en";
  const charset = doc.createElement("meta");
  charset.setAttribute("charset", "utf-8");
  doc.head.prepend(charset);
  const viewport = doc.createElement("meta");
  viewport.name = "viewport";
  viewport.content = "width=device-width,initial-scale=1";
  doc.head.append(viewport);
  doc.body.style.margin = "0";
  if ("srcDoc" in content) {
    const frame = doc.createElement("iframe");
    frame.title = title;
    frame.setAttribute("sandbox", "allow-scripts");
    frame.srcdoc = content.srcDoc;
    frame.style.cssText = "display:block;width:100%;height:100vh;border:0";
    doc.body.append(frame);
  } else {
    const img = doc.createElement("img");
    img.alt = title;
    img.src = content.image.src;
    img.style.cssText = "max-width:100%;height:auto";
    doc.body.style.cssText = "margin:0;display:grid;place-items:center;min-height:100vh";
    doc.documentElement.style.colorScheme = readIsDarkTheme() ? "dark" : "light";
    doc.body.append(img);
  }
  return "<!doctype html>" + doc.documentElement.outerHTML;
}

async function offlineIcon(): Promise<string> {
  try {
    // Embed just the Web shell's 32px icon, not its entire multi-resolution ICO.
    const response = await fetch("favicon-32.png", { credentials: "same-origin" });
    if (!response.ok || !response.headers.get("content-type")?.startsWith("image/png")) return "";
    const png = new Uint8Array(await response.arrayBuffer());
    // ICONDIR and one 32-bit ICONDIRENTRY, followed by the original PNG bytes.
    const ico = new Uint8Array(22 + png.length);
    ico.set([0, 0, 1, 0, 1, 0, 32, 32, 0, 0, 1, 0, 32, 0]);
    const header = new DataView(ico.buffer);
    header.setUint32(14, png.length, true);
    header.setUint32(18, 22, true);
    ico.set(png, 22);
    return `<link rel="icon" href="data:image/x-icon;base64,${encodeBytes(ico)}">`;
  } catch {
    // A shell without the Web icon can still download its local content.
  }
  return "";
}

export async function offlineHtmlBlob(html: string): Promise<Blob> {
  const icon = await offlineIcon();
  const metadata = '<meta name="robots" content="noindex">' + icon;
  return new Blob([html.replace("</head>", metadata + "</head>")], {
    type: "text/html;charset=utf-8",
  });
}

export async function convertImage(source: Blob, format: "png" | "jpg"): Promise<Blob> {
  const bitmap = await createImageBitmap(source);
  try {
    const { width, height } = bitmap;
    if (width > 16_384 || height > 16_384 || width * height > 4_096 * 4_096) {
      throw new Error("Image exceeds the export canvas limit");
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Image export unavailable");
    if (format === "jpg") {
      context.fillStyle = "white";
      context.fillRect(0, 0, width, height);
    }
    context.drawImage(bitmap, 0, 0);
    const type = format === "jpg" ? "image/jpeg" : "image/png";
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (blob?.type === type) resolve(blob);
          else reject(new Error("Image export failed"));
        },
        type,
        0.92,
      );
    });
  } finally {
    bitmap.close();
  }
}
