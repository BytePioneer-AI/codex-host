import { svgEl } from "./illustrations.js";

/**
 * 4 distinct vintage line-art robot mascots matching 02-partners.png:
 * 0 = Deep Blue round-visor bot (Codex)
 * 1 = Warm Orange satellite-goggle bot (Claude Code)
 * 2 = Vintage Teal happy-helmet scarf bot (Antigravity)
 * 3 = Soft Purple winking-monitor twin-antenna bot (Pi)
 */
export function createRobotSvg(document: Document, variant: 0 | 1 | 2 | 3): SVGSVGElement {
  const palettes = [
    { stroke: "#1f5386", fill: "#2b6298", soft: "#dcebf7" },
    { stroke: "#be5722", fill: "#d96c35", soft: "#fcead9" },
    { stroke: "#236f67", fill: "#2e847b", soft: "#daf1ec" },
    { stroke: "#694d99", fill: "#7d5eb0", soft: "#ece4f8" },
  ] as const;
  const p = palettes[variant];

  const svg = svgEl(document, "svg", {
    class: "ar-robot-svg",
    viewBox: "0 0 96 96",
    role: "img",
    "aria-hidden": "true",
  });

  if (variant === 0) {
    // Variant 0: Round dome head, single ball antenna, dark visor with two vertical pill eyes
    svg.append(
      // Motion accent dashes
      svgEl(document, "path", {
        d: "M64 20 L68 13 M72 24 L79 18 M76 31 L84 28",
        stroke: p.stroke,
        "stroke-width": 2.2,
        "stroke-linecap": "round",
      }),
      // Antenna
      svgEl(document, "line", {
        x1: 42,
        y1: 16,
        x2: 42,
        y2: 26,
        stroke: p.stroke,
        "stroke-width": 2.6,
      }),
      svgEl(document, "circle", {
        cx: 42,
        cy: 13,
        r: 4.5,
        fill: p.soft,
        stroke: p.stroke,
        "stroke-width": 2.4,
      }),
      // Body & shoulders
      svgEl(document, "path", {
        d: "M16 94 C18 76 28 70 46 70 C64 70 76 76 78 94 Z",
        fill: p.soft,
        stroke: p.stroke,
        "stroke-width": 2.6,
      }),
      svgEl(document, "path", {
        d: "M28 76 Q46 82 66 76",
        fill: "none",
        stroke: p.stroke,
        "stroke-width": 2.2,
      }),
      svgEl(document, "rect", { x: 40, y: 82, width: 12, height: 5, rx: 2, fill: p.fill }),
      // Left ear dial
      svgEl(document, "rect", {
        x: 14,
        y: 40,
        width: 8,
        height: 18,
        rx: 4,
        fill: p.fill,
        stroke: p.stroke,
        "stroke-width": 2.2,
      }),
      // Head
      svgEl(document, "rect", {
        x: 20,
        y: 26,
        width: 52,
        height: 42,
        rx: 20,
        fill: "#fffdf6",
        stroke: p.stroke,
        "stroke-width": 2.8,
      }),
      // Visor screen
      svgEl(document, "rect", { x: 28, y: 34, width: 38, height: 24, rx: 10, fill: p.fill }),
      // Two bright vertical pill eyes
      svgEl(document, "rect", { x: 38, y: 40, width: 6, height: 12, rx: 3, fill: "#fffdf6" }),
      svgEl(document, "rect", { x: 51, y: 40, width: 6, height: 12, rx: 3, fill: "#fffdf6" }),
      // Neck
      svgEl(document, "rect", { x: 38, y: 67, width: 16, height: 5, fill: p.fill }),
    );
    return svg;
  }

  if (variant === 1) {
    // Variant 1: Tilted satellite dish antenna + rounded square retro head + big round goggle eyes
    svg.append(
      // Motion lines left
      svgEl(document, "path", {
        d: "M24 22 L18 16 M18 30 L11 26 M29 17 L27 11",
        stroke: p.stroke,
        "stroke-width": 2.2,
        "stroke-linecap": "round",
      }),
      // Satellite dish antenna
      svgEl(document, "line", {
        x1: 52,
        y1: 28,
        x2: 56,
        y2: 18,
        stroke: p.stroke,
        "stroke-width": 2.6,
      }),
      svgEl(document, "path", {
        d: "M42 12 Q57 24 69 13 Z",
        fill: p.fill,
        stroke: p.stroke,
        "stroke-width": 2.2,
      }),
      svgEl(document, "line", {
        x1: 56,
        y1: 15,
        x2: 61,
        y2: 8,
        stroke: p.stroke,
        "stroke-width": 2.2,
      }),
      svgEl(document, "circle", { cx: 62, cy: 7, r: 2.3, fill: p.stroke }),
      // Body & chest panel
      svgEl(document, "path", {
        d: "M16 94 C18 76 28 70 48 70 C68 70 76 76 78 94 Z",
        fill: p.fill,
        stroke: p.stroke,
        "stroke-width": 2.6,
      }),
      svgEl(document, "rect", {
        x: 34,
        y: 78,
        width: 28,
        height: 14,
        rx: 3,
        fill: "#fffdf6",
        stroke: p.stroke,
        "stroke-width": 2,
      }),
      svgEl(document, "circle", { cx: 41, cy: 85, r: 2.1, fill: p.fill }),
      svgEl(document, "circle", { cx: 48, cy: 85, r: 2.1, fill: p.fill }),
      svgEl(document, "circle", { cx: 55, cy: 85, r: 2.1, fill: p.fill }),
      // Ears
      svgEl(document, "rect", {
        x: 14,
        y: 40,
        width: 9,
        height: 19,
        rx: 4,
        fill: p.fill,
        stroke: p.stroke,
        "stroke-width": 2.2,
      }),
      // Head box
      svgEl(document, "rect", {
        x: 22,
        y: 27,
        width: 54,
        height: 40,
        rx: 12,
        fill: "#fffdf6",
        stroke: p.stroke,
        "stroke-width": 2.8,
      }),
      // Inner face outline
      svgEl(document, "rect", {
        x: 28,
        y: 33,
        width: 42,
        height: 28,
        rx: 7,
        fill: p.soft,
        stroke: p.stroke,
        "stroke-width": 2,
      }),
      // Big round goggle eyes
      svgEl(document, "circle", {
        cx: 41,
        cy: 47,
        r: 7.5,
        fill: "#fffdf6",
        stroke: p.stroke,
        "stroke-width": 2.6,
      }),
      svgEl(document, "circle", {
        cx: 58,
        cy: 47,
        r: 7.5,
        fill: "#fffdf6",
        stroke: p.stroke,
        "stroke-width": 2.6,
      }),
      svgEl(document, "circle", { cx: 42, cy: 47, r: 2.6, fill: p.stroke }),
      svgEl(document, "circle", { cx: 59, cy: 47, r: 2.6, fill: p.stroke }),
      svgEl(document, "line", {
        x1: 48.5,
        y1: 47,
        x2: 50.5,
        y2: 47,
        stroke: p.stroke,
        "stroke-width": 2.6,
      }),
    );
    return svg;
  }

  if (variant === 2) {
    // Variant 2: Smooth astronaut dome helmet + smiling ^ ^ visor eyes + fluttering scarf
    svg.append(
      // Motion lines top right
      svgEl(document, "path", {
        d: "M70 22 L75 15 M77 27 L84 22 M80 34 L88 32",
        stroke: p.stroke,
        "stroke-width": 2.2,
        "stroke-linecap": "round",
      }),
      // Body
      svgEl(document, "path", {
        d: "M22 94 C24 76 34 71 50 71 C66 71 74 77 76 94 Z",
        fill: p.soft,
        stroke: p.stroke,
        "stroke-width": 2.6,
      }),
      // Fluttering scarf tail on left
      svgEl(document, "path", {
        d: "M34 72 C22 72 13 78 8 86 C16 86 24 84 31 79 Z",
        fill: p.fill,
        stroke: p.stroke,
        "stroke-width": 2,
      }),
      svgEl(document, "path", {
        d: "M32 69 Q50 76 68 69 L65 76 Q50 82 35 76 Z",
        fill: p.fill,
        stroke: p.stroke,
        "stroke-width": 2,
      }),
      // Helmet head
      svgEl(document, "circle", {
        cx: 48,
        cy: 46,
        r: 24,
        fill: "#fffdf6",
        stroke: p.stroke,
        "stroke-width": 2.8,
      }),
      // Side ear cup
      svgEl(document, "rect", {
        x: 18,
        y: 38,
        width: 9,
        height: 18,
        rx: 4.5,
        fill: p.fill,
        stroke: p.stroke,
        "stroke-width": 2.2,
      }),
      // Dark curved visor
      svgEl(document, "rect", { x: 30, y: 34, width: 38, height: 24, rx: 12, fill: p.fill }),
      // Happy crescent smile eyes ^ ^
      svgEl(document, "path", {
        d: "M37 47 Q42 40 47 47",
        fill: "none",
        stroke: "#fffdf6",
        "stroke-width": 2.8,
        "stroke-linecap": "round",
      }),
      svgEl(document, "path", {
        d: "M53 47 Q58 40 63 47",
        fill: "none",
        stroke: "#fffdf6",
        "stroke-width": 2.8,
        "stroke-linecap": "round",
      }),
    );
    return svg;
  }

  // Variant 3: Twin ball antennas + boxy monitor screen with winking | < face
  svg.append(
    // Motion lines
    svgEl(document, "path", {
      d: "M74 22 L80 16 M79 29 L87 25 M81 36 L88 35",
      stroke: p.stroke,
      "stroke-width": 2.2,
      "stroke-linecap": "round",
    }),
    // Twin antennas
    svgEl(document, "line", {
      x1: 37,
      y1: 28,
      x2: 33,
      y2: 17,
      stroke: p.stroke,
      "stroke-width": 2.4,
    }),
    svgEl(document, "circle", {
      cx: 32,
      cy: 14,
      r: 4,
      fill: p.soft,
      stroke: p.stroke,
      "stroke-width": 2.3,
    }),
    svgEl(document, "line", {
      x1: 59,
      y1: 28,
      x2: 63,
      y2: 17,
      stroke: p.stroke,
      "stroke-width": 2.4,
    }),
    svgEl(document, "circle", {
      cx: 64,
      cy: 14,
      r: 4,
      fill: p.soft,
      stroke: p.stroke,
      "stroke-width": 2.3,
    }),
    // Body
    svgEl(document, "path", {
      d: "M20 94 C22 76 32 71 49 71 C66 71 74 76 76 94 Z",
      fill: p.soft,
      stroke: p.stroke,
      "stroke-width": 2.6,
    }),
    svgEl(document, "circle", {
      cx: 51,
      cy: 84,
      r: 4,
      fill: "#fffdf6",
      stroke: p.stroke,
      "stroke-width": 2.2,
    }),
    // Side ear knob
    svgEl(document, "rect", {
      x: 16,
      y: 40,
      width: 9,
      height: 18,
      rx: 4,
      fill: p.fill,
      stroke: p.stroke,
      "stroke-width": 2.2,
    }),
    // Monitor head
    svgEl(document, "rect", {
      x: 24,
      y: 27,
      width: 52,
      height: 40,
      rx: 10,
      fill: "#fffdf6",
      stroke: p.stroke,
      "stroke-width": 2.8,
    }),
    // Screen inset
    svgEl(document, "rect", {
      x: 30,
      y: 33,
      width: 40,
      height: 28,
      rx: 6,
      fill: p.soft,
      stroke: p.stroke,
      "stroke-width": 2,
    }),
    // Left pill eye
    svgEl(document, "rect", { x: 40, y: 41, width: 5.5, height: 12, rx: 2.8, fill: p.stroke }),
    // Right winking '<' eye
    svgEl(document, "path", {
      d: "M61 42 L54 47 L61 52",
      fill: "none",
      stroke: p.stroke,
      "stroke-width": 2.8,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    }),
  );
  return svg;
}
