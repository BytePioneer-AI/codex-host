import { expect, it } from "vitest";
import { measureTruncatedDiffStats } from "../src/client-channel.js";

it("counts hunk lines that start with --- or +++ as removed and added lines", () => {
  // Only the lines before the `@@` header name the files. Inside the hunk,
  // `---n;` removes the line `--n;` and `+++n;` adds the line `++n;`.
  const diff = "--- a/f.c\n+++ b/f.c\n@@ -1,2 +1,2 @@\n int n = 0;\n---n;\n+++n;";
  expect(measureTruncatedDiffStats(diff, "update")).toEqual({
    added: 1,
    removed: 1,
    // "int n = 0;\n--n;" before and "int n = 0;\n++n;" after, 15 bytes each.
    bytes: 30,
  });
});
