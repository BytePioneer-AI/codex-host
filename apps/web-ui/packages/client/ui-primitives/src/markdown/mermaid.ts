/** Lazy Mermaid rendering; serialize configuration with its asynchronous render. */
import { expandErRelationshipAliases } from "./er-aliases.ts";

let rendering: Promise<unknown> = Promise.resolve();
let nextId = 0;

export interface MermaidImage {
  readonly src: string;
  readonly width: number;
  readonly height: number;
}

/** Render untrusted source to a passive SVG image, never an interactive DOM tree. */
export function renderMermaid(code: string, dark: boolean): Promise<MermaidImage> {
  const result = rendering.then(async () => {
    const { default: mermaid } = await import("mermaid");
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      theme: dark ? "dark" : "default",
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      fontFamily: "system-ui, sans-serif",
      maxTextSize: 50_000,
      maxEdges: 500,
      // Diagram directives must not override the host's safety or theme choices.
      secure: [
        "secure",
        "securityLevel",
        "startOnLoad",
        "maxTextSize",
        "maxEdges",
        "suppressErrorRendering",
        "theme",
        "themeVariables",
        "themeCSS",
        "fontFamily",
        "htmlLabels",
        "flowchart",
        "dompurifyConfig",
      ],
    });
    const container = document.createElement("div");
    container.style.cssText = "position:fixed;left:-100000px;top:0;visibility:hidden";
    document.body.appendChild(container);
    try {
      let source = code;
      if (mermaid.detectType(code) === "er") {
        try {
          await mermaid.parse(code);
        } catch (error) {
          source = expandErRelationshipAliases(code);
          if (source === code) throw error;
        }
      }
      const { svg } = await mermaid.render(`mermaid-diagram-${++nextId}`, source, container);
      const element = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
      const viewBox = element
        .getAttribute("viewBox")
        ?.trim()
        .split(/[\s,]+/u)
        .map(Number);
      const width = viewBox?.[2];
      const height = viewBox?.[3];
      if (
        width === undefined ||
        height === undefined ||
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        width <= 0 ||
        height <= 0
      ) {
        throw new Error("Mermaid returned no image dimensions");
      }
      element.setAttribute("width", String(width));
      element.setAttribute("height", String(height));
      const image = new XMLSerializer().serializeToString(element);
      return {
        src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(image)}`,
        width,
        height,
      };
    } finally {
      container.remove();
    }
  });
  rendering = result.catch(() => undefined);
  return result;
}
