import { describe, expect, it } from "vitest";
import mermaid from "mermaid";
import { expandErRelationshipAliases } from "../src/markdown/er-aliases.ts";

describe("ER relationship aliases", () => {
  it("renders inline Chinese aliases as the same entities and relationships", async () => {
    const code = `erDiagram
    PLATFORM_BOOK["平台 / 册（C1，C2）"] ||--|| ERR_SEG["错误码号段（A4）"] : "1:1 独占号段"
    PLATFORM_BOOK ||--o{ DOCUMENT["文档（A1）"] : "1:N 归属"
    DOCUMENT["文档（A1）"] }o..o| PLATFORM_BOOK : "参考"`;
    const expanded = expandErRelationshipAliases(code);
    await expect(mermaid.parse(expanded)).resolves.toMatchObject({ diagramType: "er" });
    const diagram = await mermaid.mermaidAPI.getDiagramFromText(expanded);
    const entities = [...diagram.db.getEntities().values()];
    expect(entities.map((entity: { alias: string }) => entity.alias)).toEqual([
      "平台 / 册（C1，C2）",
      "错误码号段（A4）",
      "文档（A1）",
    ]);
    expect(diagram.db.getRelationships()).toHaveLength(3);
  });

  it("leaves native aliases, attributes, labels and comments intact", () => {
    const code = `erDiagram
    %% A["comment"] ||--o{ B : ignored
    A["账户"] {
      string id PK "A[account]"
    }
    A ||--o{ B : "A[example] ||--o{ B"
    accDescr {
      A["description"] ||--o{ B : example
    }`;
    expect(expandErRelationshipAliases(code)).toBe(code);
  });

  it("preserves quoted IDs, unquoted aliases, CRLF, directives and relationship labels", async () => {
    const code = [
      "---",
      "title: Example",
      "---",
      "erDiagram",
      '    "Order Item"[订单项] ||--|{ SKU[商品] : "contains [items]"',
    ].join("\r\n");
    const expanded = expandErRelationshipAliases(code);
    expect(expanded).toContain('"Order Item"[订单项]\r\n');
    expect(expanded).toContain('"Order Item" ||--|{ SKU : "contains [items]"');
    await expect(mermaid.parse(expanded)).resolves.toMatchObject({ diagramType: "er" });
  });
});
