import { describe, expect, it } from "vitest";
import {
  clampImageZoom,
  clampOverlayOpacity,
  clampSplitPercent,
  concatByteChunks,
  formatImageDimensionsBadge,
  inferImageMediaType,
  isImageArtifactPath,
} from "../src/client/artifacts/viewer/ArtifactImageView.tsx";
import {
  adaptExcalidrawColor,
  computeSceneBounds,
  findTextElementForTarget,
  hitTestExcalidrawElement,
  isExcalidrawPath,
  moveExcalidrawElement,
  parseExcalidrawScene,
  renderExcalidrawToSvgString,
  resolveDraggableElementId,
  serializeExcalidrawScene,
  updateExcalidrawText,
  type ExcalidrawFile,
} from "../src/client/artifacts/viewer/excalidraw-scene.ts";

function buildSampleScene(): ExcalidrawFile {
  return {
    type: "excalidraw",
    version: 2,
    source: "https://example.invalid/codexhost",
    customRootTag: "preserve-me",
    appState: {
      viewBackgroundColor: "#ffffff",
      gridSize: 20,
    },
    files: {},
    elements: [
      {
        id: "frame-1",
        type: "frame",
        x: 0,
        y: 0,
        width: 540,
        height: 280,
        name: "System Flow",
      },
      {
        id: "box-a",
        type: "rectangle",
        x: 40,
        y: 80,
        width: 140,
        height: 60,
        strokeColor: "#1e1e1e",
        backgroundColor: "#a5d8ff",
        fillStyle: "solid",
        strokeWidth: 2,
        roughness: 1,
        roundness: { type: 3 },
        boundElements: [
          { id: "label-a", type: "text" },
          { id: "arrow-ab", type: "arrow" },
        ],
        customMeta: { owner: "gateway", retries: 3 },
      },
      {
        id: "label-a",
        type: "text",
        x: 70,
        y: 100,
        width: 80,
        height: 20,
        text: "Gateway",
        originalText: "Gateway",
        fontSize: 16,
        fontFamily: 2,
        textAlign: "center",
        verticalAlign: "middle",
        containerId: "box-a",
        strokeColor: "#1e1e1e",
      },
      {
        id: "box-b",
        type: "ellipse",
        x: 340,
        y: 80,
        width: 120,
        height: 60,
        strokeColor: "#1971c2",
        backgroundColor: "#d0ebff",
        fillStyle: "hachure",
        strokeWidth: 2,
        roughness: 0,
      },
      {
        id: "arrow-ab",
        type: "arrow",
        x: 184,
        y: 110,
        width: 152,
        height: 0,
        strokeColor: "#1e1e1e",
        strokeWidth: 2,
        points: [
          [0, 0],
          [152, 0],
        ],
        startBinding: { elementId: "box-a", gap: 4, focus: 0 },
        endBinding: { elementId: "box-b", gap: 4, focus: 0 },
        endArrowhead: "arrow",
      },
      {
        id: "arrow-unbound",
        type: "arrow",
        x: 110,
        y: 144,
        width: 0,
        height: 76,
        points: [
          [0, 0],
          [0, 76],
        ],
        startBinding: { elementId: "box-a", gap: 4 },
        endBinding: null,
        endArrowhead: "triangle",
      },
      {
        id: "deleted-node",
        type: "diamond",
        x: 900,
        y: 900,
        width: 100,
        height: 100,
        isDeleted: true,
      },
    ],
  };
}

describe("excalidraw-scene", () => {
  it("recognizes .excalidraw paths and media types", () => {
    expect(isExcalidrawPath("arch/system.excalidraw")).toBe(true);
    expect(isExcalidrawPath("arch/system.EXCALIDRAW.JSON")).toBe(true);
    expect(isExcalidrawPath("diagram.json", "application/vnd.excalidraw+json")).toBe(true);
    expect(isExcalidrawPath("arch/system.svg", "image/svg+xml")).toBe(false);
  });

  it("parses valid Excalidraw v2 JSON and rejects malformed inputs", () => {
    const sample = buildSampleScene();
    const ok = parseExcalidrawScene(JSON.stringify(sample));
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.scene.elements).toHaveLength(sample.elements.length);
      expect(ok.scene.customRootTag).toBe("preserve-me");
    }

    expect(parseExcalidrawScene("").ok).toBe(false);
    expect(parseExcalidrawScene("{not json").ok).toBe(false);
    expect(parseExcalidrawScene('{"type":"other","elements":[]}').ok).toBe(false);
    expect(parseExcalidrawScene('{"type":"excalidraw","elements":"bad"}').ok).toBe(false);
    expect(
      parseExcalidrawScene('{"type":"excalidraw","elements":[{"id":"1","type":"rect"}]}').ok,
    ).toBe(false);
  });

  it("moves containerId text labels and recalculates bound arrow endpoints when dragging a shape", () => {
    const original = buildSampleScene();
    const moved = moveExcalidrawElement(original, "box-a", 30, 50);

    // Original remains untouched (immutable).
    expect(original.elements.find((e) => e.id === "box-a")?.x).toBe(40);
    expect(original.elements.find((e) => e.id === "label-a")?.y).toBe(100);

    // Box and bound label both shift by (+30, +50).
    const boxA = moved.elements.find((e) => e.id === "box-a")!;
    const labelA = moved.elements.find((e) => e.id === "label-a")!;
    expect(boxA.x).toBe(70);
    expect(boxA.y).toBe(130);
    expect(labelA.x).toBe(100);
    expect(labelA.y).toBe(150);

    // Arrow bound to box-a (start) and box-b (end) stays anchored to box-a's moved perimeter.
    const arrowAB = moved.elements.find((e) => e.id === "arrow-ab")!;
    expect(arrowAB.points?.[0]).toEqual([0, 0]);
    const startWorldX = arrowAB.x;
    const startWorldY = arrowAB.y;
    // Right edge of box-a is at x = 70 + 140 = 210, gap 4 -> ~214.
    expect(startWorldX).toBeGreaterThan(205);
    expect(startWorldX).toBeLessThan(220);
    expect(startWorldY).toBeGreaterThan(130);
    expect(startWorldY).toBeLessThan(190);

    // Unbound arrow tail keeps its exact world endpoint (110, 220) while its start follows box-a.
    const arrowUnbound = moved.elements.find((e) => e.id === "arrow-unbound")!;
    const endPt = arrowUnbound.points![arrowUnbound.points!.length - 1]!;
    expect(Math.round(arrowUnbound.x + endPt[0])).toBe(110);
    expect(Math.round(arrowUnbound.y + endPt[1])).toBe(220);
    expect(arrowUnbound.y).toBeGreaterThan(185);
  });

  it("updates text elements and preserves unknown root/element properties on serialize round-trip", () => {
    const scene = buildSampleScene();
    const updated = updateExcalidrawText(scene, "label-a", "API Gateway\nv2");
    const serialized = serializeExcalidrawScene(updated);
    const reparsed = parseExcalidrawScene(serialized);

    expect(reparsed.ok).toBe(true);
    if (!reparsed.ok) return;

    const label = reparsed.scene.elements.find((e) => e.id === "label-a")!;
    expect(label.text).toBe("API Gateway\nv2");
    expect(label.originalText).toBe("API Gateway\nv2");
    expect(reparsed.scene.customRootTag).toBe("preserve-me");
    expect(reparsed.scene.elements.find((e) => e.id === "box-a")?.customMeta).toEqual({
      owner: "gateway",
      retries: 3,
    });
  });

  it("computes scene bounds ignoring deleted elements and renders valid escaped SVG", () => {
    const scene = buildSampleScene();
    const bounds = computeSceneBounds(scene.elements, 20);
    // Deleted node at (900, 900) must not inflate scene bounds.
    expect(bounds.maxX).toBeLessThan(650);
    expect(bounds.maxY).toBeLessThan(350);
    expect(bounds.width).toBeGreaterThan(500);

    const lightSvg = renderExcalidrawToSvgString(scene, { dark: false, includeBackground: true });
    expect(lightSvg.startsWith("<svg ")).toBe(true);
    expect(lightSvg.endsWith("</svg>")).toBe(true);
    expect(lightSvg).toContain("Gateway");
    expect(lightSvg).toContain("System Flow");
    expect(lightSvg).toContain("<ellipse");
    expect(lightSvg).toContain("<pattern");
    expect(lightSvg).not.toContain("deleted-node");

    // Dark mode adapts ink and background cleanly.
    const darkSvg = renderExcalidrawToSvgString(scene, { dark: true, includeBackground: true });
    expect(darkSvg).toContain("#161618");
    expect(adaptExcalidrawColor("#1e1e1e", true, "stroke")).toBe("#e8eaed");

    // XML special chars in text are escaped.
    const escapedScene = updateExcalidrawText(scene, "label-a", 'A <B> & "C"');
    const escapedSvg = renderExcalidrawToSvgString(escapedScene);
    expect(escapedSvg).toContain("A &lt;B&gt; &amp; &quot;C&quot;");
    expect(escapedSvg).not.toContain("<B>");
  });

  it("resolves hit testing, draggable container IDs, and double-click text targets", () => {
    const scene = buildSampleScene();
    const hitLabel = hitTestExcalidrawElement(scene, 110, 110);
    expect(hitLabel?.id).toBe("label-a");
    expect(resolveDraggableElementId(scene, "label-a")).toBe("box-a");
    expect(findTextElementForTarget(scene, "box-a")?.id).toBe("label-a");
    expect(findTextElementForTarget(scene, "label-a")?.id).toBe("label-a");
    expect(findTextElementForTarget(scene, "box-b")).toBeNull();
  });
});

describe("ArtifactImageView helpers", () => {
  it("clamps slider split percent, overlay opacity, and zoom safely", () => {
    expect(clampSplitPercent(-12)).toBe(0);
    expect(clampSplitPercent(42.5)).toBe(42.5);
    expect(clampSplitPercent(140)).toBe(100);
    expect(clampSplitPercent(Number.NaN)).toBe(50);

    expect(clampOverlayOpacity(-5)).toBe(0);
    expect(clampOverlayOpacity(75)).toBe(75);
    expect(clampOverlayOpacity(120)).toBe(100);
    expect(clampOverlayOpacity(Number.POSITIVE_INFINITY)).toBe(50);

    expect(clampImageZoom(0.1)).toBe(0.25);
    expect(clampImageZoom(1.5)).toBe(1.5);
    expect(clampImageZoom(9)).toBe(4);
    expect(clampImageZoom(Number.NaN)).toBe(1);
  });

  it("identifies raster image paths, infers MIME types, formats badges, and concatenates chunks", () => {
    expect(isImageArtifactPath("shots/hero.png")).toBe(true);
    expect(isImageArtifactPath("shots/photo.JPEG")).toBe(true);
    expect(isImageArtifactPath("shots/anim.webp")).toBe(true);
    expect(isImageArtifactPath("shots/demo.gif")).toBe(true);
    expect(isImageArtifactPath("diagrams/arch.svg", "image/svg+xml")).toBe(false);

    expect(inferImageMediaType("a.webp")).toBe("image/webp");
    expect(inferImageMediaType("a.jpg")).toBe("image/jpeg");
    expect(inferImageMediaType("a.bin", "image/gif")).toBe("image/gif");

    expect(formatImageDimensionsBadge(1920, 1080, 248 * 1024)).toMatch(/^1920 × 1080 · 248/);
    expect(formatImageDimensionsBadge(null, null, 2048)).toMatch(/2/);

    const merged = concatByteChunks([new Uint8Array([1, 2]), new Uint8Array([3, 4, 5])]);
    expect(Array.from(merged)).toEqual([1, 2, 3, 4, 5]);
  });
});
