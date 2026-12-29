/*
 * Handcrafted vintage scrapbook vector illustrations for the CodexHost Annual Journal.
 * Pure declarative SVG DOM nodes (zero external assets, zero infinite animations on <svg>).
 */

import type { AnnualReportTheme } from "./model.js";

const SVG_NS = "http://www.w3.org/2000/svg";

export function svgEl<K extends keyof SVGElementTagNameMap>(
  document: Document,
  tag: K,
  attrs: Record<string, string | number>,
  ...children: (SVGElement | string)[]
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  for (const child of children) {
    if (typeof child === "string") el.append(document.createTextNode(child));
    else el.append(child);
  }
  return el;
}

/**
 * Vintage woodcut Compute Express train & mountain scene (Day Steam Express & Midnight Starlight Express).
 */
export function createTrainTicketIllustration(
  document: Document,
  theme: AnnualReportTheme,
): SVGSVGElement {
  const isNight = theme === "night";
  const svg = svgEl(document, "svg", {
    class: "ar-train-svg",
    viewBox: "0 0 360 116",
    role: "img",
    "aria-hidden": "true",
  });

  if (isNight) {
    // Deep indigo starlight sky with rounded top corners
    svg.append(
      svgEl(document, "rect", { x: 0, y: 0, width: 360, height: 116, rx: 10, fill: "#132944" }),
      // Milky way soft diagonal glow
      svgEl(document, "path", {
        d: "M74 96 Q168 38 256 8 L292 22 Q196 58 110 104 Z",
        fill: "#d99d80",
        opacity: 0.18,
      }),
      svgEl(document, "path", {
        d: "M96 92 Q182 42 264 14 L282 22 Q198 54 118 98 Z",
        fill: "#f7dfb0",
        opacity: 0.14,
      }),
    );

    // Stars & 4-point sparkles
    for (const [cx, cy, r] of [
      [24, 24, 1.3],
      [48, 16, 1.0],
      [78, 30, 1.2],
      [112, 18, 1.5],
      [146, 28, 1.1],
      [176, 15, 1.3],
      [204, 34, 1.2],
      [234, 16, 1.5],
      [268, 22, 1.1],
      [296, 14, 1.4],
      [326, 28, 1.2],
      [344, 18, 1.0],
      [164, 46, 1.1],
      [194, 40, 1.0],
      [218, 26, 1.1],
      [248, 36, 1.2],
    ] as const) {
      svg.append(svgEl(document, "circle", { cx, cy, r, fill: "#f9e3a2", opacity: 0.92 }));
    }
    for (const [sx, sy, s] of [
      [126, 30, 5.5],
      [278, 32, 4.5],
      [330, 18, 4],
    ] as const) {
      svg.append(
        svgEl(document, "path", {
          d: `M${sx} ${sy - s} Q${sx} ${sy} ${sx + s} ${sy} Q${sx} ${sy} ${sx} ${sy + s} Q${sx} ${sy} ${sx - s} ${sy} Q${sx} ${sy} ${sx} ${sy - s} Z`,
          fill: "#fff0be",
        }),
      );
    }

    // Snow-capped dark indigo mountains on left
    svg.append(
      svgEl(document, "path", {
        d: "M0 100 L44 26 L88 74 L124 44 L172 96 L0 104 Z",
        fill: "#203d61",
      }),
      svgEl(document, "path", {
        d: "M44 26 L34 45 L44 40 L52 48 L58 42 Z",
        fill: "#f5ebd5",
        opacity: 0.94,
      }),
      svgEl(document, "path", {
        d: "M124 44 L116 56 L124 52 L131 58 L136 53 Z",
        fill: "#f5ebd5",
        opacity: 0.88,
      }),
      // Distant dark ridge & ground
      svgEl(document, "path", {
        d: "M0 94 Q120 76 240 86 T360 92 L360 116 L0 116 Z",
        fill: "#1a3352",
      }),
      // Railway track line
      svgEl(document, "path", {
        d: "M16 104 Q180 94 348 106",
        fill: "none",
        stroke: "#f4e6c8",
        "stroke-width": 2,
        opacity: 0.85,
      }),
      svgEl(document, "path", {
        d: "M16 109 Q180 100 348 111",
        fill: "none",
        stroke: "#8cb0d8",
        "stroke-width": 1.3,
        opacity: 0.55,
      }),
    );

    // Headlight glowing beam to the right
    svg.append(
      svgEl(document, "path", {
        d: "M279 75 L360 54 L360 98 L279 86 Z",
        fill: "#fce29a",
        opacity: 0.34,
      }),
      svgEl(document, "path", {
        d: "M281 77 L360 64 L360 90 L281 84 Z",
        fill: "#fff3c4",
        opacity: 0.42,
      }),
    );

    // Night Express train cars (warm terracotta + cream roof & stripe)
    svg.append(
      // Rear cars
      svgEl(document, "path", {
        d: "M34 90 Q110 81 190 74 L190 88 Q110 95 34 100 Z",
        fill: "#d96c38",
      }),
      svgEl(document, "path", {
        d: "M34 89 Q110 80 190 73 L190 76 Q110 83 34 92 Z",
        fill: "#f7eedb",
      }),
      svgEl(document, "path", {
        d: "M36 96 Q110 89 190 83",
        fill: "none",
        stroke: "#f7eedb",
        "stroke-width": 1.8,
      }),
      // Main locomotive body
      svgEl(document, "path", {
        d: "M192 67 Q228 57 254 57 L268 62 Q278 66 283 78 L284 91 L192 94 Z",
        fill: "#df6e36",
      }),
      // Cream streamlined roof & nose band
      svgEl(document, "path", {
        d: "M192 67 Q228 57 254 57 L267 61 L262 66 Q230 65 192 71 Z",
        fill: "#f7eedb",
      }),
      svgEl(document, "path", {
        d: "M192 85 L283 83 L283 87 L192 89 Z",
        fill: "#f7eedb",
      }),
      // Dark undercarriage
      svgEl(document, "path", {
        d: "M42 100 L282 91 L282 96 L42 103 Z",
        fill: "#112238",
      }),
    );

    // Warm lit cabin windows along the cars
    for (const [wx, wy, ww, wh] of [
      [50, 91, 10, 4],
      [65, 89, 11, 4],
      [81, 87, 12, 4.5],
      [98, 85, 12, 4.5],
      [115, 83, 13, 5],
      [133, 81, 13, 5],
      [152, 79, 14, 5.5],
      [171, 77, 14, 5.5],
      [198, 73, 15, 8],
      [218, 71, 16, 8.5],
      [239, 68, 17, 9],
      [260, 68, 14, 8],
    ] as const) {
      svg.append(
        svgEl(document, "rect", { x: wx, y: wy, width: ww, height: wh, rx: 1.5, fill: "#fce49f" }),
      );
    }

    // Glowing headlight bulb
    svg.append(svgEl(document, "circle", { cx: 277, cy: 80, r: 4, fill: "#fff9dc" }));
    return svg;
  }

  // --- DAY MODE: Vintage Woodcut Steam Express (1:1 01-ticket.png) ---
  svg.append(
    svgEl(document, "rect", { x: 0, y: 0, width: 360, height: 116, rx: 6, fill: "#faf3e3" }),
  );

  // Terraced pixel-style orange steam cloud above the chimney
  svg.append(
    svgEl(document, "path", {
      d: "M126 30 H136 V24 H148 V18 H164 V12 H186 V18 H206 V14 H220 V22 H234 V32 H222 V38 H212 V34 H196 V40 H178 V36 H164 V42 H144 V36 H126 Z",
      fill: "#faf3e3",
      stroke: "#df783c",
      "stroke-width": 2.1,
      "stroke-linejoin": "miter",
    }),
  );

  // Orange sparkles & '+' stars on the right sky
  for (const [px, py, s] of [
    [252, 22, 5.5],
    [276, 36, 4.5],
    [266, 16, 2.8],
    [282, 18, 2.8],
    [260, 38, 2.4],
  ] as const) {
    svg.append(
      svgEl(document, "path", {
        d: `M${px} ${py - s} V${py + s} M${px - s} ${py} H${px + s}`,
        stroke: "#df783c",
        "stroke-width": s > 4 ? 2 : 1.5,
        "stroke-linecap": "round",
      }),
    );
  }
  svg.append(
    svgEl(document, "path", {
      d: "M304 16 Q304 25 313 25 Q304 25 304 34 Q304 25 295 25 Q304 25 304 16 Z",
      fill: "none",
      stroke: "#df783c",
      "stroke-width": 1.8,
      "stroke-linejoin": "round",
    }),
  );

  // Blue-gray woodcut mountains (left & far right)
  svg.append(
    svgEl(document, "path", {
      d: "M0 78 L58 38 L108 66 L142 52 L190 80 L0 86 Z",
      fill: "#2f608e",
    }),
    // Snow highlights on mountain peaks
    svgEl(document, "path", {
      d: "M58 38 L36 58 L54 51 L62 60 L78 52 Z",
      fill: "#faf3e3",
      opacity: 0.9,
    }),
    svgEl(document, "path", {
      d: "M142 52 L130 64 L142 60 L152 66 Z",
      fill: "#faf3e3",
      opacity: 0.72,
    }),
    // Far right orange hill + blue woodland hill
    svgEl(document, "path", {
      d: "M248 76 Q298 46 360 66 L360 98 L248 98 Z",
      fill: "#df7d44",
    }),
    svgEl(document, "path", {
      d: "M272 86 Q318 60 360 72 L360 108 L272 108 Z",
      fill: "#285884",
    }),
    // Warm terracotta rolling hills left & foreground
    svgEl(document, "path", {
      d: "M0 68 Q62 56 134 80 L0 98 Z",
      fill: "#e08046",
    }),
    // Woodcut hill contour lines
    svgEl(document, "path", {
      d: "M4 76 Q52 67 104 82 M4 84 Q48 77 92 89",
      fill: "none",
      stroke: "#faf3e3",
      "stroke-width": 1,
      opacity: 0.55,
    }),
    // Dark navy tree foliage silhouette
    svgEl(document, "path", {
      d: "M0 98 Q18 82 36 90 Q52 78 72 88 Q90 84 106 96 L106 106 L0 106 Z",
      fill: "#1a3c60",
    }),
    // Foreground warm striped meadow bottom-left
    svgEl(document, "path", {
      d: "M0 102 Q72 88 158 116 L0 116 Z",
      fill: "#e08046",
    }),
    svgEl(document, "path", {
      d: "M10 109 Q68 98 130 116",
      fill: "none",
      stroke: "#faf3e3",
      "stroke-width": 1.1,
      opacity: 0.6,
    }),
    // Foreground blue hill right
    svgEl(document, "path", {
      d: "M138 116 Q216 88 292 116 Z",
      fill: "#234e78",
    }),
    // Curving railway track bed & sleepers
    svgEl(document, "path", {
      d: "M74 98 Q210 78 336 116",
      fill: "none",
      stroke: "#1c3858",
      "stroke-width": 3,
    }),
    svgEl(document, "path", {
      d: "M82 103 Q212 84 316 116",
      fill: "none",
      stroke: "#1c3858",
      "stroke-width": 2.2,
    }),
    svgEl(document, "path", {
      d: "M96 101 Q212 82 322 115",
      fill: "none",
      stroke: "#faf3e3",
      "stroke-width": 3.5,
      "stroke-dasharray": "3 7",
    }),
  );

  // Vintage steam train passenger coaches (curved receding left)
  svg.append(
    svgEl(document, "path", {
      d: "M74 88 L178 60 L182 78 L78 97 Z",
      fill: "#1a3858",
    }),
    svgEl(document, "path", {
      d: "M74 88 L178 60 L180 64 L76 91 Z",
      fill: "#df783c",
    }),
  );
  // Coach cream windows
  for (const [wx, wy, ww, wh] of [
    [82, 87, 7, 5],
    [93, 84, 8, 5.5],
    [105, 81, 8, 6],
    [118, 77, 9, 6.5],
    [132, 74, 9, 7],
    [146, 70, 10, 7.5],
    [161, 66, 11, 8],
  ] as const) {
    svg.append(
      svgEl(document, "rect", {
        x: wx,
        y: wy,
        width: ww,
        height: wh,
        rx: 1,
        fill: "#faf3e3",
        transform: `rotate(-14 ${wx} ${wy})`,
      }),
    );
  }

  // Steam locomotive cabin, boiler, smokestack, headlamp, wheels & orange cowcatcher
  svg.append(
    // Cab
    svgEl(document, "path", {
      d: "M178 58 L216 48 L220 79 L182 84 Z",
      fill: "#183350",
    }),
    svgEl(document, "rect", { x: 186, y: 60, width: 10, height: 11, rx: 1.5, fill: "#faf3e3" }),
    svgEl(document, "rect", { x: 200, y: 57, width: 10, height: 11, rx: 1.5, fill: "#faf3e3" }),
    // Boiler barrel
    svgEl(document, "path", {
      d: "M214 55 L268 48 C276 48 282 56 282 67 L282 80 L216 82 Z",
      fill: "#183350",
    }),
    // Boiler highlights & brass bands
    svgEl(document, "path", {
      d: "M218 61 L270 55 M218 68 L274 63",
      stroke: "#faf3e3",
      "stroke-width": 1.6,
      opacity: 0.85,
    }),
    // Steam dome & smokestack
    svgEl(document, "ellipse", { cx: 234, cy: 50, rx: 9, ry: 5, fill: "#183350" }),
    svgEl(document, "path", {
      d: "M250 51 L248 39 L260 39 L258 50 Z",
      fill: "#183350",
    }),
    svgEl(document, "rect", { x: 246, y: 36, width: 16, height: 4, rx: 1.5, fill: "#df783c" }),
    // Front headlamp
    svgEl(document, "circle", {
      cx: 274,
      cy: 61,
      r: 4.5,
      fill: "#faf3e3",
      stroke: "#df783c",
      "stroke-width": 1.5,
    }),
    // Orange striped cowcatcher
    svgEl(document, "path", {
      d: "M258 76 L284 74 L294 92 L254 92 Z",
      fill: "#df783c",
      stroke: "#183350",
      "stroke-width": 1.6,
    }),
    svgEl(document, "path", {
      d: "M264 76 L262 91 M271 75 L272 91 M278 75 L283 91",
      stroke: "#faf3e3",
      "stroke-width": 1.3,
    }),
    // Wheels along undercarriage
    svgEl(document, "circle", {
      cx: 204,
      cy: 86,
      r: 5.5,
      fill: "#183350",
      stroke: "#faf3e3",
      "stroke-width": 1.5,
    }),
    svgEl(document, "circle", {
      cx: 222,
      cy: 86,
      r: 5.5,
      fill: "#183350",
      stroke: "#faf3e3",
      "stroke-width": 1.5,
    }),
    svgEl(document, "circle", {
      cx: 240,
      cy: 86,
      r: 6.5,
      fill: "#183350",
      stroke: "#faf3e3",
      "stroke-width": 1.6,
    }),
  );

  return svg;
}

export { createGroupChatRoundtableSvg, createRobotSvg } from "./illustrations-robots.js";

/**
 * Brain-circuit glowing lightbulb postage stamp art matching 05-reasoning.png.
 */
export function createBrainBulbStampSvg(document: Document): SVGSVGElement {
  const svg = svgEl(document, "svg", {
    class: "ar-brain-stamp__svg",
    viewBox: "0 0 100 112",
    role: "img",
    "aria-hidden": "true",
  });

  // Radiating warm amber rays
  for (const [x1, y1, x2, y2] of [
    [50, 8, 50, 17],
    [22, 18, 29, 25],
    [78, 18, 71, 25],
    [12, 42, 21, 44],
    [88, 42, 79, 44],
    [18, 66, 26, 61],
    [82, 66, 74, 61],
  ] as const) {
    svg.append(
      svgEl(document, "line", {
        x1,
        y1,
        x2,
        y2,
        stroke: "#e49c36",
        "stroke-width": 2.8,
        "stroke-linecap": "round",
      }),
    );
  }

  // Brain-shaped deep-blue bulb silhouette
  svg.append(
    svgEl(document, "path", {
      d: "M50 23 C36 23 26 32 26 44 C26 53 31 60 36 66 C39 70 40 74 40 78 H60 C60 74 61 70 64 66 C69 60 74 53 74 44 C74 32 64 23 50 23 Z",
      fill: "#23537d",
      stroke: "#173a5a",
      "stroke-width": 2,
    }),
    // Neural circuit traces in warm cream-gold
    svgEl(document, "path", {
      d: "M47 76 V34 M53 76 V34 M47 46 L38 40 V34 M47 56 L36 52 M47 38 L41 32 M53 46 L62 40 V34 M53 56 L64 52 M53 38 L59 32 M38 46 L33 46 M62 46 L67 46",
      fill: "none",
      stroke: "#f6df98",
      "stroke-width": 2,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    }),
  );

  // Circuit nodes
  for (const [cx, cy] of [
    [38, 34],
    [62, 34],
    [33, 46],
    [67, 46],
    [36, 52],
    [64, 52],
    [41, 32],
    [59, 32],
  ] as const) {
    svg.append(svgEl(document, "circle", { cx, cy, r: 2.4, fill: "#f9e7ac" }));
  }

  // Terracotta screw bulb base
  svg.append(
    svgEl(document, "rect", { x: 40, y: 78, width: 20, height: 5, rx: 2, fill: "#e18432" }),
    svgEl(document, "rect", { x: 41, y: 84, width: 18, height: 5, rx: 2, fill: "#d56f28" }),
    svgEl(document, "path", { d: "M43 90 H57 L54 97 H46 Z", fill: "#b8551f" }),
  );

  return svg;
}

/**
 * Cozy late-night dual-screen coding Polaroid scene matching 03-relay.png:
 * Starry moonlit window, curtains, warm desk lamp, laptop + monitor with `>_`, coffee mug, potted plant.
 */
export function createLateNightPolaroidSvg(document: Document): SVGSVGElement {
  const svg = svgEl(document, "svg", {
    class: "ar-polaroid__svg",
    viewBox: "0 0 360 198",
    role: "img",
    "aria-hidden": "true",
  });

  // Night window & starry sky background
  svg.append(
    svgEl(document, "rect", { x: 0, y: 0, width: 360, height: 198, fill: "#1d314a" }),
    // Window frame & mullions
    svgEl(document, "rect", {
      x: 64,
      y: 6,
      width: 224,
      height: 122,
      fill: "#162a42",
      stroke: "#48596c",
      "stroke-width": 4,
    }),
    svgEl(document, "line", {
      x1: 108,
      y1: 6,
      x2: 108,
      y2: 128,
      stroke: "#48596c",
      "stroke-width": 3.5,
    }),
    svgEl(document, "line", {
      x1: 204,
      y1: 6,
      x2: 204,
      y2: 128,
      stroke: "#48596c",
      "stroke-width": 3.5,
    }),
    svgEl(document, "line", {
      x1: 64,
      y1: 68,
      x2: 288,
      y2: 68,
      stroke: "#48596c",
      "stroke-width": 3,
    }),
  );

  // Crescent moon & stars outside window
  svg.append(
    svgEl(document, "path", {
      d: "M154 22 A14 14 0 1 0 166 44 A11 11 0 1 1 154 22 Z",
      fill: "#f7dc84",
    }),
  );
  for (const [cx, cy, r] of [
    [122, 26, 1.5],
    [136, 48, 1.2],
    [182, 22, 1.8],
    [188, 52, 1.2],
    [224, 34, 1.5],
    [244, 18, 2],
    [264, 44, 1.4],
  ] as const) {
    svg.append(svgEl(document, "circle", { cx, cy, r, fill: "#fae5a2", opacity: 0.9 }));
  }
  svg.append(
    svgEl(document, "path", {
      d: "M244 12 Q244 18 250 18 Q244 18 244 24 Q244 18 238 18 Q244 18 244 12 Z",
      fill: "#fff0bd",
    }),
    // Night foliage silhouettes outside window
    svgEl(document, "path", {
      d: "M66 126 Q92 92 126 112 Q154 88 188 114 Q226 94 268 118 L286 126 Z",
      fill: "#26415c",
    }),
  );

  // Warm striped curtains left & right
  svg.append(
    svgEl(document, "path", { d: "M0 0 H68 Q56 64 46 136 H0 Z", fill: "#c69262" }),
    svgEl(document, "path", {
      d: "M14 0 Q10 68 6 136 M32 0 Q26 68 20 136 M50 0 Q42 68 34 136",
      stroke: "#845d3c",
      "stroke-width": 4,
      opacity: 0.55,
    }),
    svgEl(document, "path", { d: "M292 0 H360 V136 H314 Q304 64 292 0 Z", fill: "#c69262" }),
    svgEl(document, "path", {
      d: "M310 0 Q318 68 324 136 M328 0 Q334 68 340 136 M346 0 Q350 68 354 136",
      stroke: "#845d3c",
      "stroke-width": 4,
      opacity: 0.55,
    }),
  );

  // Warm golden lamp light wash across desk
  svg.append(
    svgEl(document, "path", {
      d: "M74 78 L156 154 L14 154 Z",
      fill: "#f8c970",
      opacity: 0.24,
    }),
  );

  // Wooden desk surface
  svg.append(
    svgEl(document, "rect", { x: 0, y: 146, width: 360, height: 52, fill: "#b87e4c" }),
    svgEl(document, "rect", { x: 0, y: 146, width: 360, height: 5, fill: "#d49a64" }),
    svgEl(document, "rect", { x: 0, y: 174, width: 360, height: 24, fill: "#865732" }),
  );

  // Vintage angled desk lamp (left)
  svg.append(
    svgEl(document, "ellipse", { cx: 28, cy: 152, rx: 14, ry: 4.5, fill: "#38485a" }),
    svgEl(document, "path", {
      d: "M26 150 L18 102 L58 64 L76 74",
      fill: "none",
      stroke: "#243446",
      "stroke-width": 4.2,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    }),
    // Lamp shade
    svgEl(document, "path", {
      d: "M58 62 C68 54 88 58 96 74 L68 88 C60 80 54 70 58 62 Z",
      fill: "#c96d34",
      stroke: "#243446",
      "stroke-width": 2,
    }),
    svgEl(document, "ellipse", {
      cx: 82,
      cy: 81,
      rx: 15,
      ry: 5.5,
      fill: "#ffe494",
      transform: "rotate(-26 82 81)",
    }),
  );

  // Stacked notebook / books on far left
  svg.append(
    svgEl(document, "rect", {
      x: 8,
      y: 155,
      width: 42,
      height: 10,
      rx: 2,
      fill: "#445a70",
      stroke: "#203042",
      "stroke-width": 1.5,
    }),
    svgEl(document, "rect", {
      x: 10,
      y: 149,
      width: 38,
      height: 7,
      rx: 1.5,
      fill: "#efe2c6",
      stroke: "#203042",
      "stroke-width": 1.4,
    }),
  );

  // Glowing sync cable linking laptop & monitor
  svg.append(
    svgEl(document, "path", {
      d: "M154 148 Q174 140 194 148",
      fill: "none",
      stroke: "#f6d884",
      "stroke-width": 2.4,
      "stroke-dasharray": "4 3",
    }),
  );

  // Laptop (left-center) with `>_` prompt
  svg.append(
    svgEl(document, "path", {
      d: "M76 108 L150 106 L154 152 L82 154 Z",
      fill: "#efe5cf",
      stroke: "#23364b",
      "stroke-width": 2.2,
    }),
    svgEl(document, "path", {
      d: "M81 112 L146 110 L149 148 L86 150 Z",
      fill: "#1a2d44",
    }),
    // Laptop terminal `>_`
    svgEl(document, "path", {
      d: "M96 123 L106 129 L96 135 M110 135 H122",
      fill: "none",
      stroke: "#f9df8e",
      "stroke-width": 2.8,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    }),
    // Laptop keyboard deck
    svgEl(document, "path", {
      d: "M82 154 L154 152 L170 164 L96 167 Z",
      fill: "#e8dcc2",
      stroke: "#23364b",
      "stroke-width": 2,
    }),
  );

  // Ceramic coffee mug in the middle
  svg.append(
    svgEl(document, "rect", {
      x: 168,
      y: 141,
      width: 20,
      height: 22,
      rx: 3,
      fill: "#efe3c9",
      stroke: "#23364b",
      "stroke-width": 1.8,
    }),
    svgEl(document, "path", {
      d: "M188 146 C194 146 194 157 188 157",
      fill: "none",
      stroke: "#23364b",
      "stroke-width": 2,
    }),
  );

  // Desktop monitor (right-center) with `>_` prompt
  svg.append(
    svgEl(document, "rect", {
      x: 228,
      y: 138,
      width: 26,
      height: 14,
      fill: "#d9ccb0",
      stroke: "#23364b",
      "stroke-width": 1.8,
    }),
    svgEl(document, "rect", {
      x: 214,
      y: 150,
      width: 54,
      height: 5,
      rx: 2,
      fill: "#efe3c9",
      stroke: "#23364b",
      "stroke-width": 1.8,
    }),
    svgEl(document, "rect", {
      x: 192,
      y: 76,
      width: 108,
      height: 68,
      rx: 6,
      fill: "#efe3c9",
      stroke: "#23364b",
      "stroke-width": 2.4,
    }),
    svgEl(document, "rect", { x: 198, y: 82, width: 96, height: 52, rx: 3, fill: "#1a2d44" }),
    // Monitor terminal `>_`
    svgEl(document, "path", {
      d: "M214 97 L226 105 L214 113 M231 113 H246",
      fill: "none",
      stroke: "#f9df8e",
      "stroke-width": 3.2,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    }),
    // Compact keyboard & mouse
    svgEl(document, "path", {
      d: "M202 158 H278 L283 166 H197 Z",
      fill: "#efe3c9",
      stroke: "#23364b",
      "stroke-width": 1.8,
    }),
    svgEl(document, "ellipse", {
      cx: 298,
      cy: 162,
      rx: 9,
      ry: 4.5,
      fill: "#efe3c9",
      stroke: "#23364b",
      "stroke-width": 1.8,
    }),
  );

  // Potted trailing green plant on the right
  svg.append(
    svgEl(document, "path", {
      d: "M310 120 H342 L337 154 H315 Z",
      fill: "#e6c38d",
      stroke: "#23364b",
      "stroke-width": 2,
    }),
    svgEl(document, "path", {
      d: "M326 120 C318 96 306 86 296 78 M326 120 C328 96 336 82 348 76 M326 120 C338 110 348 128 346 160",
      fill: "none",
      stroke: "#34644e",
      "stroke-width": 2.4,
      "stroke-linecap": "round",
    }),
  );
  for (const [lx, ly, rot] of [
    [304, 82, -32],
    [314, 96, -18],
    [324, 78, 12],
    [340, 88, 30],
    [346, 108, 42],
    [344, 134, 65],
    [348, 152, 78],
  ] as const) {
    svg.append(
      svgEl(document, "ellipse", {
        cx: lx,
        cy: ly,
        rx: 9,
        ry: 4.8,
        fill: "#4a7f5e",
        stroke: "#23364b",
        "stroke-width": 1.4,
        transform: `rotate(${rot} ${lx} ${ly})`,
      }),
    );
  }

  // Desk chair backrest silhouette in front center
  svg.append(
    svgEl(document, "path", {
      d: "M166 198 C170 174 196 166 226 166 C256 166 276 174 282 198 Z",
      fill: "#594335",
      stroke: "#23364b",
      "stroke-width": 2.2,
    }),
  );

  return svg;
}

/** Decorative vintage corner postage stamp SVG (mountain, pines, moon-mountain, night-mountain). */
export function createMiniPostageStampSvg(
  document: Document,
  kind: "mountain-blue" | "pines-orange" | "moon-mountain" | "night-mountain",
): SVGSVGElement {
  const svg = svgEl(document, "svg", {
    class: "ar-stamp-art",
    viewBox: "0 0 48 48",
    role: "img",
    "aria-hidden": "true",
  });

  if (kind === "mountain-blue") {
    svg.append(
      svgEl(document, "rect", { x: 2, y: 2, width: 44, height: 44, fill: "#6995bd" }),
      svgEl(document, "path", { d: "M2 46 L24 14 L46 46 Z", fill: "#2e5c8a" }),
      svgEl(document, "path", { d: "M24 14 L15 28 L22 24 L27 29 L33 27 Z", fill: "#fbf5e8" }),
      svgEl(document, "path", { d: "M2 46 L14 31 L25 46 Z", fill: "#487aa6" }),
    );
    return svg;
  }

  if (kind === "pines-orange") {
    svg.append(
      svgEl(document, "rect", { x: 2, y: 2, width: 44, height: 44, fill: "#f4cca0" }),
      // Left smaller pine
      svgEl(document, "path", { d: "M15 21 L8 33 H22 Z M15 29 L7 41 H23 Z", fill: "#c96732" }),
      svgEl(document, "rect", { x: 13.5, y: 40, width: 3, height: 5, fill: "#9e4d22" }),
      // Right taller pine
      svgEl(document, "path", { d: "M31 12 L22 26 H40 Z M31 22 L21 36 H41 Z", fill: "#d86e34" }),
      svgEl(document, "rect", { x: 29.5, y: 36, width: 3.5, height: 9, fill: "#9e4d22" }),
    );
    return svg;
  }

  if (kind === "moon-mountain") {
    svg.append(
      svgEl(document, "rect", { x: 2, y: 2, width: 44, height: 44, fill: "#5a86af" }),
      svgEl(document, "path", {
        d: "M17 11 A7.5 7.5 0 1 0 24 22 A6 6 0 1 1 17 11 Z",
        fill: "#fbe59d",
      }),
      svgEl(document, "path", { d: "M2 46 L20 26 L34 38 L46 28 L46 46 Z", fill: "#284f78" }),
      svgEl(document, "path", { d: "M20 26 L14 34 L20 31 L25 35 Z", fill: "#f7eedb" }),
    );
    return svg;
  }

  // night-mountain (04-midnight / 07-night-data)
  svg.append(
    svgEl(document, "rect", { x: 2, y: 2, width: 44, height: 44, fill: "#183150" }),
    svgEl(document, "circle", { cx: 33, cy: 14, r: 5, fill: "#f8df8c" }),
    svgEl(document, "circle", { cx: 14, cy: 12, r: 1.3, fill: "#f8df8c" }),
    svgEl(document, "circle", { cx: 22, cy: 18, r: 1.1, fill: "#f8df8c" }),
    svgEl(document, "path", { d: "M2 46 L18 22 L31 35 L46 24 L46 46 Z", fill: "#dc6e38" }),
    svgEl(document, "path", { d: "M18 22 L12 31 L18 28 L23 32 Z", fill: "#faf2e0" }),
  );
  return svg;
}

/** Realistic metallic silver paperclip SVG (01, 02, 03, 04, 05, 06, 07). */
export function createPaperclipSvg(document: Document): SVGSVGElement {
  return svgEl(
    document,
    "svg",
    { class: "ar-paperclip-svg", viewBox: "0 0 28 54", role: "img", "aria-hidden": "true" },
    svgEl(document, "path", {
      d: "M19 14 V38 C19 45 9 45 9 38 V12 C9 4 21 4 21 12 V36 C21 41 13 41 13 36 V16",
      fill: "none",
      stroke: "#6f6a62",
      "stroke-width": 2.6,
      "stroke-linecap": "round",
    }),
    svgEl(document, "path", {
      d: "M18 14 V38 C18 44 10 44 10 38 V12 C10 5 20 5 20 12 V36",
      fill: "none",
      stroke: "#e3ded5",
      "stroke-width": 1,
      "stroke-linecap": "round",
      opacity: 0.75,
    }),
  );
}

/** Stacked coins icon for the scalloped cache-savings sticker (02-partners & 04-midnight). */
export function createStackedCoinsSvg(document: Document): SVGSVGElement {
  const svg = svgEl(document, "svg", {
    class: "ar-coins-svg",
    viewBox: "0 0 64 28",
    role: "img",
    "aria-hidden": "true",
  });
  svg.append(
    // Left sparkle
    svgEl(document, "path", {
      d: "M8 10 Q8 15 13 15 Q8 15 8 20 Q8 15 3 15 Q8 15 8 10 Z",
      fill: "none",
      stroke: "#f6ecd4",
      "stroke-width": 1.4,
    }),
    // Right sparkle
    svgEl(document, "path", {
      d: "M56 10 Q56 15 61 15 Q56 15 56 20 Q56 15 51 15 Q56 15 56 10 Z",
      fill: "none",
      stroke: "#f6ecd4",
      "stroke-width": 1.4,
    }),
    // Rear stack (right)
    svgEl(document, "ellipse", {
      cx: 38,
      cy: 19,
      rx: 9,
      ry: 3.4,
      fill: "#286e65",
      stroke: "#f6ecd4",
      "stroke-width": 1.5,
    }),
    svgEl(document, "ellipse", {
      cx: 38,
      cy: 15,
      rx: 9,
      ry: 3.4,
      fill: "#286e65",
      stroke: "#f6ecd4",
      "stroke-width": 1.5,
    }),
    svgEl(document, "ellipse", {
      cx: 38,
      cy: 11,
      rx: 9,
      ry: 3.4,
      fill: "#388c82",
      stroke: "#f6ecd4",
      "stroke-width": 1.5,
    }),
    // Front stack (left)
    svgEl(document, "ellipse", {
      cx: 26,
      cy: 22,
      rx: 9,
      ry: 3.4,
      fill: "#286e65",
      stroke: "#f6ecd4",
      "stroke-width": 1.5,
    }),
    svgEl(document, "ellipse", {
      cx: 26,
      cy: 18,
      rx: 9,
      ry: 3.4,
      fill: "#388c82",
      stroke: "#f6ecd4",
      "stroke-width": 1.5,
    }),
  );
  return svg;
}

/** 8-lobed scalloped die-cut sticker background SVG (02-partners, 04-midnight, 07-night-data). */
export function createScallopBgSvg(
  document: Document,
  variant: "wide" | "round",
  isNight: boolean,
): SVGSVGElement {
  const fill = isNight ? "#267262" : "#347f77";
  const outer = isNight ? "#dff6ea" : "#faf3e3";
  const inner = isNight ? "#c5eedb" : "#f5ebd5";

  if (variant === "wide") {
    const svg = svgEl(document, "svg", {
      class: "ar-scallop__bg",
      viewBox: "0 0 260 156",
      preserveAspectRatio: "none",
      "aria-hidden": "true",
    });
    const pathD =
      "M62 20 C84 4 176 4 198 20 C222 18 242 36 240 58 C256 72 256 84 240 98 C242 120 222 138 198 136 C176 152 84 152 62 136 C38 138 18 120 20 98 C4 84 4 72 20 58 C18 36 38 18 62 20 Z";
    svg.append(
      svgEl(document, "path", { d: pathD, fill: outer }),
      svgEl(document, "path", {
        d: pathD,
        fill,
        transform: "translate(130 78) scale(0.945 0.925) translate(-130 -78)",
      }),
      svgEl(document, "path", {
        d: pathD,
        fill: "none",
        stroke: inner,
        "stroke-width": 1.8,
        transform: "translate(130 78) scale(0.89 0.86) translate(-130 -78)",
      }),
    );
    return svg;
  }

  // Round 8-lobed flower sticker (04-midnight)
  const svg = svgEl(document, "svg", {
    class: "ar-scallop__bg",
    viewBox: "0 0 180 180",
    preserveAspectRatio: "none",
    "aria-hidden": "true",
  });
  const roundD =
    "M90 10 C106 10 116 18 126 24 C140 24 154 36 154 52 C164 62 170 74 170 90 C170 106 164 118 154 128 C154 144 140 156 126 156 C116 162 106 170 90 170 C74 170 64 162 54 156 C40 156 26 144 26 128 C16 118 10 106 10 90 C10 74 16 62 26 52 C26 36 40 24 54 24 C64 18 74 10 90 10 Z";
  svg.append(
    svgEl(document, "path", { d: roundD, fill: outer }),
    svgEl(document, "path", {
      d: roundD,
      fill,
      transform: "translate(90 90) scale(0.93) translate(-90 -90)",
    }),
    svgEl(document, "path", {
      d: roundD,
      fill: "none",
      stroke: inner,
      "stroke-width": 1.8,
      transform: "translate(90 90) scale(0.86) translate(-90 -90)",
    }),
  );
  return svg;
}

/** Decorative golden laurel branch SVG (left or right side) for 04-midnight & 07-night-data. */
export function createLaurelBranchSvg(
  document: Document,
  side: "left" | "right",
  color = "#e8c266",
): SVGSVGElement {
  const svg = svgEl(document, "svg", {
    class: `ar-laurel-branch is-${side}`,
    viewBox: "0 0 46 86",
    "aria-hidden": "true",
  });
  const g = svgEl(document, "g", {
    transform: side === "right" ? "translate(46 0) scale(-1 1)" : "",
  });
  // Main curved stem
  g.append(
    svgEl(document, "path", {
      d: "M38 80 C16 66 12 34 28 8",
      fill: "none",
      stroke: color,
      "stroke-width": 2.2,
      "stroke-linecap": "round",
    }),
  );
  // Paired leaves along the branch
  for (const [cx, cy, rot] of [
    [28, 12, -30],
    [19, 20, -56],
    [28, 26, 20],
    [14, 34, -64],
    [25, 40, 14],
    [14, 48, -55],
    [25, 55, 8],
    [18, 63, -44],
    [30, 69, -4],
    [26, 75, -28],
  ] as const) {
    g.append(
      svgEl(document, "ellipse", {
        cx,
        cy,
        rx: 7.2,
        ry: 3.1,
        fill: color,
        transform: `rotate(${rot} ${cx} ${cy})`,
      }),
    );
  }
  svg.append(g);
  return svg;
}

/** Dotted travel-journal flight path + map pin SVG under page headers (01, 03, 04, 05, 06). */
export function createMapTrailSvg(document: Document, isNight: boolean): SVGSVGElement {
  const stroke = isNight ? "#f4d382" : "#5a5248";
  const svg = svgEl(document, "svg", {
    class: "ar-map-trail",
    viewBox: "0 0 220 26",
    "aria-hidden": "true",
  });
  svg.append(
    svgEl(document, "path", {
      d: "M12 8 C20 22 40 20 38 11 C36 4 25 12 40 19 C66 28 96 6 132 16 C158 23 182 22 198 14",
      fill: "none",
      stroke,
      "stroke-width": 1.35,
      "stroke-dasharray": "4 4",
      "stroke-linecap": "round",
      opacity: 0.72,
    }),
    // Location pin
    svgEl(document, "path", {
      d: "M202 4 C197.5 4 194 7.5 194 12 C194 17 202 23 202 23 C202 23 210 17 210 12 C210 7.5 206.5 4 202 4 Z",
      fill: isNight ? "#f4d382" : "#4b433b",
    }),
    svgEl(document, "circle", { cx: 202, cy: 11.5, r: 2.6, fill: isNight ? "#102036" : "#f8f4ea" }),
  );
  return svg;
}

/** Padlock vector icon for privacy shields and local-only red seals (01 & 06). */
export function createPadlockSvg(document: Document, size = 14): SVGSVGElement {
  return svgEl(
    document,
    "svg",
    {
      class: "ar-padlock-svg",
      width: size,
      height: size,
      viewBox: "0 0 20 20",
      "aria-hidden": "true",
    },
    svgEl(document, "path", {
      d: "M6 9 V6.5 A4 4 0 0 1 14 6.5 V9",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": 2.2,
      "stroke-linecap": "round",
    }),
    svgEl(document, "rect", {
      x: 4,
      y: 8.5,
      width: 12,
      height: 9.5,
      rx: 2.2,
      fill: "currentColor",
    }),
    svgEl(document, "circle", { cx: 10, cy: 12.6, r: 1.3, fill: "#fffdf6" }),
    svgEl(document, "rect", { x: 9.3, y: 13.4, width: 1.4, height: 2.4, rx: 0.6, fill: "#fffdf6" }),
  );
}

/** Wavy postal cancellation lines next to the round red seal (05-reasoning). */
export function createPostalWavesSvg(document: Document): SVGSVGElement {
  const svg = svgEl(document, "svg", {
    class: "ar-postal-waves",
    viewBox: "0 0 56 26",
    "aria-hidden": "true",
  });
  for (const y of [6, 13, 20]) {
    svg.append(
      svgEl(document, "path", {
        d: `M2 ${y} Q15 ${y - 4} 28 ${y} T54 ${y}`,
        fill: "none",
        stroke: "currentColor",
        "stroke-width": 1.6,
        "stroke-linecap": "round",
      }),
    );
  }
  return svg;
}

/** Midnight crescent moon & constellation line ornaments for Night pages (04 & 07). */
export function createNightSkyOrnaments(document: Document): {
  moon: SVGSVGElement;
  constellation: SVGSVGElement;
} {
  const moon = svgEl(
    document,
    "svg",
    { class: "ar-night-moon", viewBox: "0 0 32 32", "aria-hidden": "true" },
    svgEl(document, "path", {
      d: "M17 4 A12 12 0 1 0 28 21 A9.2 9.2 0 1 1 17 4 Z",
      fill: "#f7dc84",
    }),
  );
  const constellation = svgEl(
    document,
    "svg",
    { class: "ar-night-constellation", viewBox: "0 0 54 44", "aria-hidden": "true" },
    svgEl(document, "path", {
      d: "M8 32 L22 22 L42 8 M22 22 L38 36",
      fill: "none",
      stroke: "#f4d382",
      "stroke-width": 1.3,
      opacity: 0.72,
    }),
    svgEl(document, "circle", { cx: 8, cy: 32, r: 2.3, fill: "#fae6a5" }),
    svgEl(document, "circle", { cx: 22, cy: 22, r: 2.6, fill: "#fae6a5" }),
    svgEl(document, "circle", { cx: 42, cy: 8, r: 3, fill: "#fff2c2" }),
    svgEl(document, "circle", { cx: 38, cy: 36, r: 2.4, fill: "#fae6a5" }),
  );
  return { moon, constellation };
}
