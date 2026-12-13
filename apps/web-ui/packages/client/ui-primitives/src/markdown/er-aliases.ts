const entity = String.raw`(?:"[^"\r\n]+"|(?:[^\x00-\x7F]|[\w*-])+)`;
const alias = String.raw`(?:[ \t]*\[${entity}\])`;
const cardinality = String.raw`(?:\|\||o\||\|o|o\{|\}o|\|\{|\}\||1)`;
const relationship = new RegExp(
  String.raw`^([ \t]*)(${entity})(${alias})?[ \t]+(${cardinality}(?:--|\.\.|\.-|-\.)${cardinality})[ \t]+(${entity})(${alias})?([ \t]*:[^\r\n]*)$`,
  "u",
);
const attributes = new RegExp(String.raw`^[ \t]*${entity}(?:${alias})?[ \t]*\{`, "u");

/**
 * Mermaid accepts aliases on entity declarations, but not relationship endpoints.
 * Expand only complete relationship lines; keep labels and opaque text blocks verbatim.
 * The renderer calls this only after the native ER parser rejects the original source.
 */
export function expandErRelationshipAliases(code: string): string {
  const newline = code.includes("\r\n") ? "\r\n" : "\n";
  let inDiagram = false;
  let blockEnd: RegExp | undefined;
  return code.replace(/^[^\r\n]+/gmu, (line) => {
    if (blockEnd !== undefined) {
      if (blockEnd.test(line)) blockEnd = undefined;
      return line;
    }
    if (/^[ \t]*erDiagram\b/u.test(line)) inDiagram = true;
    if (!inDiagram) return line;
    if (/^[ \t]*%%\{/u.test(line)) {
      if (!/\}%%/u.test(line)) blockEnd = /\}%%/u;
      return line;
    }
    if (/^[ \t]*accDescr[ \t]*\{/iu.test(line) || attributes.test(line)) {
      if (!/\}/u.test(line)) blockEnd = /\}/u;
      return line;
    }
    const match = relationship.exec(line);
    if (match === null || (match[3] === undefined && match[6] === undefined)) return line;
    const [, indent, left, leftAlias, relation, right, rightAlias, label] = match;
    return [
      ...(leftAlias === undefined ? [] : [`${indent}${left}${leftAlias}`]),
      ...(rightAlias === undefined ? [] : [`${indent}${right}${rightAlias}`]),
      `${indent}${left} ${relation} ${right}${label}`,
    ].join(newline);
  });
}
