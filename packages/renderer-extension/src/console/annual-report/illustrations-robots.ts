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

/**
 * Hand-drawn multi-agent group chat roundtable illustration: three retro robots passing
 * `@` mentions across speech bubbles around a warm desk (Day cream / Night starlight).
 */
export function createGroupChatRoundtableSvg(document: Document, isNight: boolean): SVGSVGElement {
  const svg = svgEl(document, "svg", {
    viewBox: "0 0 360 124",
    class: "ar-gc-roundtable-svg",
    "aria-hidden": "true",
  });

  const bg = isNight ? "#12243f" : "#f3ead6";
  const arcBg = isNight ? "#1a3357" : "#e9dbc0";
  const desk = isNight ? "#7b5a3c" : "#c88a4b";
  const deskStroke = isNight ? "#d8b48a" : "#253447";
  const ink = isNight ? "#f5ebd6" : "#1f324a";
  const bubbleBg = isNight ? "#1d385c" : "#fffdf7";
  const bubbleStroke = isNight ? "#7ea8d4" : "#2b5f94";
  const arrowColor = isNight ? "#f3c769" : "#d96b34";

  // Backdrop rounded scene
  svg.append(
    svgEl(document, "rect", {
      x: 2,
      y: 2,
      width: 356,
      height: 120,
      rx: 10,
      fill: bg,
      stroke: isNight ? "rgba(148,184,224,0.34)" : "rgba(138,122,98,0.28)",
      "stroke-width": 1.4,
    }),
    // Soft spotlight arch behind the roundtable
    svgEl(document, "ellipse", {
      cx: 180,
      cy: 96,
      rx: 138,
      ry: 58,
      fill: arcBg,
      opacity: isNight ? 0.65 : 0.72,
    }),
  );

  // Night stars or Day warm sparkles
  const sparkles: readonly [number, number, number][] = [
    [34, 24, 3.2],
    [326, 22, 3.5],
    [296, 38, 2.2],
    [68, 36, 2.2],
  ];
  for (const [cx, cy, r] of sparkles) {
    svg.append(
      svgEl(document, "path", {
        d: `M${cx} ${cy - r * 1.6} L${cx + r * 0.45} ${cy - r * 0.45} L${cx + r * 1.6} ${cy} L${cx + r * 0.45} ${cy + r * 0.45} L${cx} ${cy + r * 1.6} L${cx - r * 0.45} ${cy + r * 0.45} L${cx - r * 1.6} ${cy} L${cx - r * 0.45} ${cy - r * 0.45} Z`,
        fill: isNight ? "#f5d77d" : "#df833e",
      }),
    );
  }

  // Curved dotted `@` relay arcs between the 3 speech bubbles
  svg.append(
    svgEl(document, "path", {
      d: "M108 32 Q144 12 162 24",
      fill: "none",
      stroke: arrowColor,
      "stroke-width": 2,
      "stroke-dasharray": "4 3",
      "stroke-linecap": "round",
    }),
    svgEl(document, "path", {
      d: "M156 18 L164 25 L155 28",
      fill: "none",
      stroke: arrowColor,
      "stroke-width": 2,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    }),
    svgEl(document, "path", {
      d: "M202 24 Q230 12 254 32",
      fill: "none",
      stroke: arrowColor,
      "stroke-width": 2,
      "stroke-dasharray": "4 3",
      "stroke-linecap": "round",
    }),
    svgEl(document, "path", {
      d: "M251 24 L256 33 L246 32",
      fill: "none",
      stroke: arrowColor,
      "stroke-width": 2,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    }),
  );

  // Three speech bubbles with @ tags
  const bubbles: readonly { x: number; y: number; w: number; tag: string; accent: string }[] = [
    { x: 52, y: 20, w: 54, tag: "@codex", accent: "#2b6096" },
    { x: 152, y: 12, w: 56, tag: "@claude", accent: "#dc7038" },
    { x: 254, y: 20, w: 54, tag: "@agy", accent: "#34847b" },
  ];
  for (const b of bubbles) {
    const g = svgEl(document, "g", {});
    g.append(
      svgEl(document, "rect", {
        x: b.x,
        y: b.y,
        width: b.w,
        height: 22,
        rx: 8,
        fill: bubbleBg,
        stroke: isNight ? bubbleStroke : b.accent,
        "stroke-width": 1.8,
      }),
      svgEl(document, "path", {
        d: `M${b.x + b.w / 2 - 4} ${b.y + 22} L${b.x + b.w / 2} ${b.y + 28} L${b.x + b.w / 2 + 4} ${b.y + 22}`,
        fill: bubbleBg,
        stroke: isNight ? bubbleStroke : b.accent,
        "stroke-width": 1.6,
        "stroke-linejoin": "round",
      }),
    );
    const txt = svgEl(document, "text", {
      x: b.x + b.w / 2,
      y: b.y + 14.5,
      "text-anchor": "middle",
      "font-size": 10,
      "font-weight": 800,
      fill: isNight ? "#f7ecd5" : b.accent,
      "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
    });
    txt.textContent = b.tag;
    g.append(txt);
    svg.append(g);
  }

  // Three compact seated robot heads behind the roundtable
  const heads: readonly {
    cx: number;
    cy: number;
    stroke: string;
    fill: string;
    visor: string;
    kind: 0 | 1 | 2;
  }[] = [
    { cx: 80, cy: 76, stroke: "#2b6096", fill: "#dcebf8", visor: "#2b6096", kind: 0 },
    { cx: 180, cy: 68, stroke: "#d46a34", fill: "#fce8d6", visor: "#c95b27", kind: 1 },
    { cx: 280, cy: 76, stroke: "#2f8479", fill: "#d7f0ea", visor: "#256d63", kind: 2 },
  ];
  for (const h of heads) {
    const g = svgEl(document, "g", {});
    // Antenna
    g.append(
      svgEl(document, "line", {
        x1: h.cx,
        y1: h.cy - 22,
        x2: h.cx,
        y2: h.cy - 15,
        stroke: h.stroke,
        "stroke-width": 2.2,
        "stroke-linecap": "round",
      }),
      svgEl(document, "circle", {
        cx: h.cx,
        cy: h.cy - 24,
        r: 3,
        fill: h.kind === 1 ? "#f29d4b" : h.stroke,
      }),
      // Body shoulders
      svgEl(document, "rect", {
        x: h.cx - 18,
        y: h.cy + 15,
        width: 36,
        height: 18,
        rx: 7,
        fill: h.fill,
        stroke: h.stroke,
        "stroke-width": 2.2,
      }),
      // Head frame
      svgEl(document, "rect", {
        x: h.cx - 21,
        y: h.cy - 15,
        width: 42,
        height: 30,
        rx: h.kind === 0 ? 12 : 8,
        fill: "#fffdf6",
        stroke: h.stroke,
        "stroke-width": 2.4,
      }),
      // Face screen
      svgEl(document, "rect", {
        x: h.cx - 15,
        y: h.cy - 9,
        width: 30,
        height: 18,
        rx: 5,
        fill: h.fill,
        stroke: h.stroke,
        "stroke-width": 1.6,
      }),
    );
    if (h.kind === 2) {
      // Smiling curved eyes
      g.append(
        svgEl(document, "path", {
          d: `M${h.cx - 10} ${h.cy + 1} Q${h.cx - 6} ${h.cy - 5} ${h.cx - 2} ${h.cy + 1}`,
          fill: "none",
          stroke: h.visor,
          "stroke-width": 2.2,
          "stroke-linecap": "round",
        }),
        svgEl(document, "path", {
          d: `M${h.cx + 2} ${h.cy + 1} Q${h.cx + 6} ${h.cy - 5} ${h.cx + 10} ${h.cy + 1}`,
          fill: "none",
          stroke: h.visor,
          "stroke-width": 2.2,
          "stroke-linecap": "round",
        }),
      );
    } else {
      g.append(
        svgEl(document, "circle", { cx: h.cx - 6, cy: h.cy, r: 2.8, fill: h.visor }),
        svgEl(document, "circle", { cx: h.cx + 6, cy: h.cy, r: 2.8, fill: h.visor }),
      );
    }
    svg.append(g);
  }

  // Semicircular warm wooden roundtable in foreground
  svg.append(
    svgEl(document, "path", {
      d: "M34 120 Q180 78 326 120 Z",
      fill: desk,
      stroke: deskStroke,
      "stroke-width": 2.2,
      "stroke-linejoin": "round",
    }),
    // Tiny shared laptop/terminal icon centered on desk
    svgEl(document, "rect", {
      x: 162,
      y: 97,
      width: 36,
      height: 15,
      rx: 3,
      fill: "#1a2d44",
      stroke: "#fffdf6",
      "stroke-width": 1.4,
    }),
    svgEl(document, "path", {
      d: "M172 103 L176 105.5 L172 108 M179 108 H186",
      fill: "none",
      stroke: "#f6d27a",
      "stroke-width": 1.6,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    }),
  );

  return svg;
}
