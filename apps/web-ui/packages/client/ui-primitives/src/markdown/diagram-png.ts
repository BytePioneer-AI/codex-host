/** Export the complete passive diagram, independently of the viewer's zoom. */
import type { MermaidImage } from "./mermaid.ts";

export async function diagramPng(image: MermaidImage, dark: boolean): Promise<Blob> {
  const source = new Image();
  source.src = image.src;
  await source.decode();
  // Bound canvas allocation for large diagrams without cropping their contents.
  const scale = Math.min(
    2,
    16_384 / image.width,
    16_384 / image.height,
    Math.sqrt(16_000_000 / (image.width * image.height)),
  );
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  const context = canvas.getContext("2d");
  if (context === null) throw new Error("PNG export is unavailable");
  context.fillStyle = dark ? "#171717" : "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob === null) reject(new Error("PNG export failed"));
      else resolve(blob);
    }, "image/png");
  });
}
