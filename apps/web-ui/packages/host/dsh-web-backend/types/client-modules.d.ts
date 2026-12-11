/** Host-side API of the vendored client module service. */
import type { Context } from "@deepseek-ai/cordis";
import type { ClientAssets, ClientGraph, ClientSource } from "../src/client-assets.ts";

export interface ClientArtifactBaseline {
  readonly path: string;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly size: number;
}
export type WebBootEntry = ClientGraph["entries"][number];
export type WebBootBatch = ClientGraph["batches"][number];
export type WebBootBatchPhase = WebBootBatch["phase"];
export type WebBootGraph = ClientGraph;

export default class ClientModules implements ClientAssets {
  constructor(ctx: Context, options?: { sources?: readonly ClientSource[]; registerWeb?: boolean });
  graph(): ClientGraph;
  rebuilt(id: string): string | undefined;
  artifactBaseline(id: string): ClientArtifactBaseline | undefined;
  onGraphChanged(listener: () => void): () => void;
  onRebuilt(listener: (id: string, rev: string) => void): () => void;
  fetchBundle(request: Request): Promise<Response>;
  readBundle(url: string): { body: Buffer; contentType: string } | undefined;
}
export function bootInjections(graph: ClientGraph): unknown[];
export function orderByModuleGraph(entries: readonly WebBootEntry[]): WebBootEntry[];
