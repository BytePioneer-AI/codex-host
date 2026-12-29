/**
 * Stub for `@excalidraw/mermaid-to-excalidraw` to avoid bundling a duplicate `mermaid@11`
 * runtime inside the Excalidraw lazy chunk.
 */
export async function parseMermaidToExcalidraw(): Promise<never> {
  throw new Error(
    "Mermaid-to-Excalidraw conversion is unavailable in this bundle; view Mermaid diagrams directly as diagram artifacts.",
  );
}
