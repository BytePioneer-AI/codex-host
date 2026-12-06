import { z } from "zod";

/**
 * Browsers never expose a dropped folder's absolute path. The composer sends
 * the folder's own name and first-level entry names; the Host finds the one
 * local folder they describe. Nothing below the first level is read. Inside
 * the Desktop shell the native drop hook also reports the path, which the Host
 * checks against the same description before using it.
 */
export const DROPPED_FOLDER_RESOLVE_METHOD = "codexhost/droppedFolders/resolve";

/** Most first-level names one request carries. */
export const DROPPED_FOLDER_MAX_CHILDREN = 200;
/** Most candidates an ambiguous answer lists. */
export const DROPPED_FOLDER_MAX_CANDIDATES = 8;

const segment = z
  .string()
  .min(1)
  .max(255)
  // A backslash is an ordinary file name character on macOS and Linux.
  .refine((name) => name !== "." && name !== ".." && !/[/\u0000-\u001f\u007f]/u.test(name), {
    message: "Expected one path segment without control characters",
  });

export const droppedFolderResolveParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    name: segment,
    /** First-level entry names the page read, in any order. */
    children: z.array(segment).max(DROPPED_FOLDER_MAX_CHILDREN),
    /** Whether `children` is the folder's whole first level. */
    complete: z.boolean(),
    /** The dropped File's lastModified, when the browser reported one. */
    lastModified: z.number().finite().nonnegative().optional(),
    /**
     * Absolute path the Desktop shell's native drop hook reported for this
     * folder. The Host still checks it and searches as usual when it does not hold.
     */
    path: z
      .string()
      .min(1)
      .max(4096)
      .refine((path) => !/[\u0000-\u001f\u007f]/u.test(path), {
        message: "Expected a path without control characters",
      })
      .optional(),
  })
  .strict();
export type DroppedFolderResolveParams = z.infer<typeof droppedFolderResolveParamsSchema>;

// Response objects are not strict, so a later Host may add fields older pages ignore.
export const droppedFolderResolveResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("resolved"), path: z.string().min(1) }),
  z.object({
    status: z.literal("ambiguous"),
    /**
     * Folders that may be the dropped one; the Host could not single one out.
     * Empty when the search ended before reaching any match.
     */
    candidates: z.array(z.string().min(1)).max(DROPPED_FOLDER_MAX_CANDIDATES),
  }),
  z.object({ status: z.literal("not-found") }),
  /** The browser is not on the Host machine, or the session's files live on another Host. */
  z.object({ status: z.literal("unsupported") }),
]);
export type DroppedFolderResolveResult = z.infer<typeof droppedFolderResolveResultSchema>;
