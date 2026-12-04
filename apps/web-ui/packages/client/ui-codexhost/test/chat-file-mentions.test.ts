import { describe, expect, it } from "vitest";
import { inlineCodeFilePathToken } from "../src/client/chat-file-mentions.ts";

describe("inlineCodeFilePathToken", () => {
  it("accepts Windows drive and POSIX absolute file paths", () => {
    expect(inlineCodeFilePathToken("C:\\Temp\\scratchpad\\demo.mp4")).toBe(true);
    expect(inlineCodeFilePathToken("/tmp/scratchpad/demo.mp4")).toBe(true);
  });

  it("accepts local paths containing spaces", () => {
    expect(inlineCodeFilePathToken("/Users/me/My Files/demo.mp4")).toBe(true);
    expect(inlineCodeFilePathToken("C:\\Users\\me\\My Projects\\report final.pdf")).toBe(true);
    expect(inlineCodeFilePathToken("src/my notes/demo file.ts")).toBe(true);
  });

  it("accepts workspace-relative paths with separators and a named file segment", () => {
    expect(inlineCodeFilePathToken("src/client/chat-file-mentions.ts")).toBe(true);
    expect(inlineCodeFilePathToken("src\\client\\demo.mp4")).toBe(true);
  });

  it("rejects UNC and double-slash network paths", () => {
    expect(inlineCodeFilePathToken("\\\\host\\share\\demo.mp4")).toBe(false);
    expect(inlineCodeFilePathToken("//host/share/demo.mp4")).toBe(false);
    expect(inlineCodeFilePathToken("//tmp/demo.mp4")).toBe(false);
  });

  it("rejects slash combinations and command tokens that are not file paths", () => {
    expect(inlineCodeFilePathToken("/compact")).toBe(false);
    expect(inlineCodeFilePathToken("GET/HEAD")).toBe(false);
    expect(inlineCodeFilePathToken("true/false")).toBe(false);
    expect(inlineCodeFilePathToken("text/plain")).toBe(false);
    expect(inlineCodeFilePathToken("origin/main")).toBe(false);
    expect(inlineCodeFilePathToken("-src/demo.ts")).toBe(false);
  });

  it("rejects glob patterns and wildcards", () => {
    expect(inlineCodeFilePathToken("src/**/*.ts")).toBe(false);
    expect(inlineCodeFilePathToken("src/client/demo?.ts")).toBe(false);
  });

  it("rejects non-path tokens", () => {
    expect(inlineCodeFilePathToken("")).toBe(false);
    expect(inlineCodeFilePathToken("JSON.stringify")).toBe(false);
    expect(inlineCodeFilePathToken("npm install")).toBe(false);
    expect(inlineCodeFilePathToken("https://example.com/demo.mp4")).toBe(false);
    expect(inlineCodeFilePathToken("@src/demo.ts")).toBe(false);
    expect(inlineCodeFilePathToken("#demo.ts")).toBe(false);
    expect(inlineCodeFilePathToken("demo.ts")).toBe(false);
    expect(inlineCodeFilePathToken("src/client/")).toBe(false);
  });
});
