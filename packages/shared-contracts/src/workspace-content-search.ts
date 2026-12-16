import { z } from "zod";

export const WORKSPACE_CONTENT_SEARCH_METHOD = "codexhost/workspaceFiles/searchContent" as const;

export const workspaceContentSearchParamsSchema = z.object({
  sessionId: z.string().min(1),
  query: z.string().min(1).max(400),
  maxResults: z.number().int().min(1).max(100).optional(),
  caseSensitive: z.boolean().optional(),
});
export type WorkspaceContentSearchParams = z.infer<typeof workspaceContentSearchParamsSchema>;

export const workspaceContentSearchMatchSchema = z.object({
  path: z.string(),
  line: z.number().int().min(1),
  column: z.number().int().min(1),
  preview: z.string(),
});
export type WorkspaceContentSearchMatch = z.infer<typeof workspaceContentSearchMatchSchema>;

export const workspaceContentSearchResultSchema = z.object({
  matches: z.array(workspaceContentSearchMatchSchema),
  truncated: z.boolean(),
  timedOut: z.boolean().optional(),
});
export type WorkspaceContentSearchResult = z.infer<typeof workspaceContentSearchResultSchema>;
