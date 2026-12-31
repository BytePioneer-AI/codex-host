/**
 * Scope-aware renamer for user top-level `module`, `exports`, and `require` bindings.
 *
 * Sucrase's CommonJS transform targets those three identifiers directly inside the sandbox
 * module factory (`function(__require, __exports, __module)`), so a user top-level declaration
 * such as `const module = 1;` would collide with the injected aliases or shadow the generated
 * `require(...)` / `exports.*` calls. Using Sucrase's own pinned parser keeps renaming aligned
 * with TypeScript type spaces, JSX attributes vs member tags, destructuring, shorthand objects,
 * inner-scope shadowing, and ESM export names.
 */
import parser from "sucrase/dist/parser/index.js";
import tokenizer from "sucrase/dist/parser/tokenizer/index.js";
import types from "sucrase/dist/parser/tokenizer/types.js";
import type { Token } from "sucrase/dist/types/parser/tokenizer/index.js";
import type { Scope } from "sucrase/dist/types/parser/tokenizer/state.js";

const RESERVED_CJS_NAMES = new Set(["module", "exports", "require"]);
const RESERVED_CJS_RE = /\b(?:module|exports|require)\b/u;

const { IdentifierRole } = tokenizer;
const { TokenType: tt } = types;

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

function chooseAlias(source: string, name: string): string {
  const base = `__ch_user_${name}`;
  if (!source.includes(base)) return base;
  let suffix = 1;
  while (source.includes(`${base}_${String(suffix)}`)) {
    suffix += 1;
  }
  return `${base}_${String(suffix)}`;
}

function isTopLevelDeclRole(role: number | null): boolean {
  return (
    role === IdentifierRole.TopLevelDeclaration ||
    role === IdentifierRole.ObjectShorthandTopLevelDeclaration ||
    role === IdentifierRole.ImportDeclaration
  );
}

function isFunctionScopedDeclRole(role: number | null): boolean {
  return (
    role === IdentifierRole.FunctionScopedDeclaration ||
    role === IdentifierRole.ObjectShorthandFunctionScopedDeclaration
  );
}

function isBlockScopedDeclRole(role: number | null): boolean {
  return (
    role === IdentifierRole.BlockScopedDeclaration ||
    role === IdentifierRole.ObjectShorthandBlockScopedDeclaration
  );
}

function isDeclarationRole(role: number | null): boolean {
  return isTopLevelDeclRole(role) || isFunctionScopedDeclRole(role) || isBlockScopedDeclRole(role);
}

function findEnclosingScopes(
  scopes: readonly Scope[],
  tokenCount: number,
): {
  innermost: Array<Scope>;
  innermostFn: Array<Scope>;
} {
  const innermost = new Array<Scope>(tokenCount);
  const innermostFn = new Array<Scope>(tokenCount);
  const stack: Scope[] = [];
  let scopeIndex = scopes.length - 1;

  for (let i = tokenCount - 1; i >= 0; i -= 1) {
    while (stack.length > 0 && stack[stack.length - 1]!.startTokenIndex === i + 1) {
      stack.pop();
    }
    while (scopeIndex >= 0 && scopes[scopeIndex]!.endTokenIndex === i + 1) {
      stack.push(scopes[scopeIndex]!);
      scopeIndex -= 1;
    }
    innermost[i] = stack[stack.length - 1]!;
    for (let s = stack.length - 1; s >= 0; s -= 1) {
      if (stack[s]!.isFunctionScope) {
        innermostFn[i] = stack[s]!;
        break;
      }
    }
  }
  return { innermost, innermostFn };
}

function tokenText(source: string, token: Token): string {
  return source.slice(token.start, token.end);
}

function hasNewlineBetween(source: string, from: number, to: number): boolean {
  for (let i = from; i < to; i += 1) {
    const ch = source[i];
    if (ch === "\n" || ch === "\r") return true;
  }
  return false;
}

function isExportFromClause(source: string, tokens: readonly Token[], startIndex: number): boolean {
  let depth = 0;
  for (let i = startIndex; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.type === tt.braceL) {
      depth += 1;
    } else if (tok.type === tt.braceR) {
      depth -= 1;
      if (depth === 0) {
        const next = tokens[i + 1];
        return next !== undefined && next.type === tt.name && tokenText(source, next) === "from";
      }
    }
  }
  return false;
}

function isStatementStartKeyword(source: string, token: Token): boolean {
  const t = token.type;
  if (
    t === tt._const ||
    t === tt._let ||
    t === tt._var ||
    t === tt._function ||
    t === tt._class ||
    t === tt._export ||
    t === tt._import ||
    t === tt._if ||
    t === tt._for ||
    t === tt._while ||
    t === tt._do ||
    t === tt._switch ||
    t === tt._try ||
    t === tt._return ||
    t === tt._throw
  ) {
    return true;
  }
  return t === tt.name && tokenText(source, token) === "async";
}

function isExpressionContinuationEnd(token: Token): boolean {
  const t = token.type;
  return (
    t === tt.eq ||
    t === tt.assign ||
    t === tt.comma ||
    t === tt.question ||
    t === tt.colon ||
    t === tt.dot ||
    t === tt.questionDot ||
    t === tt.parenL ||
    t === tt.bracketL ||
    t === tt.braceL ||
    t === tt.plusMin ||
    t === tt.slash ||
    t === tt.star ||
    t === tt.modulo ||
    t === tt.exponent ||
    t === tt.logicalOR ||
    t === tt.logicalAND ||
    t === tt.nullishCoalescing ||
    t === tt.bitwiseOR ||
    t === tt.bitwiseXOR ||
    t === tt.bitwiseAND ||
    t === tt.equality ||
    t === tt.relational ||
    t === tt.bitShift ||
    t === tt.arrow
  );
}

function collectExportedDeclNames(
  source: string,
  tokens: readonly Token[],
  exportIndex: number,
  rootScope: Scope,
  innermostFn: readonly Scope[],
): { names: string[]; hasConflict: boolean; reexportStart: number; reexportEnd: number } | null {
  const next = tokens[exportIndex + 1];
  if (!next || next.isType) return null;

  if (next.type === tt._default || next.type === tt.braceL || next.type === tt.star) {
    return null;
  }

  let cursor = exportIndex + 1;
  if (next.type === tt.name && tokenText(source, next) === "async") {
    cursor += 1;
  }
  const declKw = tokens[cursor];
  if (!declKw) return null;

  if (declKw.type === tt._function || declKw.type === tt._class) {
    for (let i = cursor + 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.isType) continue;
      if (tok.type === tt.name && isTopLevelDeclRole(tok.identifierRole)) {
        const name = tokenText(source, tok);
        return {
          names: [name],
          hasConflict: RESERVED_CJS_NAMES.has(name),
          reexportStart: tokens[exportIndex]!.start,
          reexportEnd: next.start,
        };
      }
      if (tok.type === tt.parenL || tok.type === tt.braceL) break;
    }
    return null;
  }

  if (declKw.type !== tt._const && declKw.type !== tt._let && declKw.type !== tt._var) {
    return null;
  }

  const names: string[] = [];
  let hasConflict = false;
  let depth = 0;
  let inInitializer = false;

  for (let i = cursor + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const prev = tokens[i - 1]!;
    if (
      depth === 0 &&
      inInitializer &&
      hasNewlineBetween(source, prev.end, tok.start) &&
      !isExpressionContinuationEnd(prev) &&
      isStatementStartKeyword(source, tok)
    ) {
      break;
    }
    if (depth === 0 && tok.type === tt.semi) {
      break;
    }
    if (tok.type === tt.parenL || tok.type === tt.bracketL || tok.type === tt.braceL) {
      depth += 1;
    } else if (tok.type === tt.parenR || tok.type === tt.bracketR || tok.type === tt.braceR) {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && tok.type === tt.eq) {
      inInitializer = true;
    } else if (depth === 0 && tok.type === tt.comma) {
      inInitializer = false;
    }

    if (
      !inInitializer &&
      !tok.isType &&
      tok.type === tt.name &&
      (isTopLevelDeclRole(tok.identifierRole) ||
        (isFunctionScopedDeclRole(tok.identifierRole) && innermostFn[i] === rootScope))
    ) {
      const name = tokenText(source, tok);
      names.push(name);
      if (RESERVED_CJS_NAMES.has(name)) hasConflict = true;
    }
  }

  if (names.length === 0) return null;
  return {
    names,
    hasConflict,
    reexportStart: tokens[exportIndex]!.start,
    reexportEnd: next.start,
  };
}

function isTokenShadowed(
  tokenIndex: number,
  name: string,
  shadowRanges: ReadonlyMap<string, readonly Scope[]>,
): boolean {
  const ranges = shadowRanges.get(name);
  if (!ranges) return false;
  for (const scope of ranges) {
    if (tokenIndex >= scope.startTokenIndex && tokenIndex < scope.endTokenIndex) {
      return true;
    }
  }
  return false;
}

/**
 * Rename top-level user value declarations of `module`, `exports`, or `require` (and their
 * unshadowed references) so Sucrase's CommonJS output can safely bind the sandbox factory
 * parameters without `SyntaxError` or TDZ collisions.
 */
export function renameReservedCjsTopLevelBindings(
  source: string,
  options: { readonly isJsx: boolean; readonly isTs: boolean },
): string {
  if (!RESERVED_CJS_RE.test(source)) return source;

  let file: ReturnType<typeof parser.parse>;
  try {
    file = parser.parse(source, options.isJsx, options.isTs, false);
  } catch {
    // Let Sucrase's main transform produce its standard syntax error message.
    return source;
  }

  const { tokens, scopes } = file;
  const rootScope = scopes[scopes.length - 1];
  if (!rootScope || tokens.length === 0) return source;

  const { innermost, innermostFn } = findEnclosingScopes(scopes, tokens.length);

  // 1. Identify which reserved CJS names are declared in the module top-level scope.
  const conflictingNames = new Set<string>();
  const shadowRanges = new Map<string, Scope[]>();

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.isType || tok.type !== tt.name) continue;
    const role = tok.identifierRole;
    if (!isDeclarationRole(role)) continue;

    const name = tokenText(source, tok);
    if (!RESERVED_CJS_NAMES.has(name)) continue;

    const isTopLevel =
      isTopLevelDeclRole(role) || (isFunctionScopedDeclRole(role) && innermostFn[i] === rootScope);

    if (isTopLevel) {
      conflictingNames.add(name);
      continue;
    }

    const shadowScope = isFunctionScopedDeclRole(role) ? innermostFn[i] : innermost[i];
    if (shadowScope && shadowScope !== rootScope) {
      let list = shadowRanges.get(name);
      if (!list) {
        list = [];
        shadowRanges.set(name, list);
      }
      list.push(shadowScope);
    }
  }

  if (conflictingNames.size === 0) return source;

  const renames = new Map<string, string>();
  for (const name of conflictingNames) {
    renames.set(name, chooseAlias(source, name));
  }

  // 2. Collect non-overlapping text edits and any deferred `export { ... }` clauses.
  const edits: TextEdit[] = [];
  const trailingExports: string[] = [];
  const skipExportFromIndices = new Set<number>();

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.type === tt._export && !tok.isType) {
      const next = tokens[i + 1];
      if (next && next.type === tt.braceL && isExportFromClause(source, tokens, i + 1)) {
        let depth = 0;
        for (let j = i + 1; j < tokens.length; j += 1) {
          if (tokens[j]!.type === tt.braceL) depth += 1;
          else if (tokens[j]!.type === tt.braceR) {
            depth -= 1;
            if (depth === 0) break;
          }
          skipExportFromIndices.add(j);
        }
        continue;
      }

      const exportedDecl = collectExportedDeclNames(source, tokens, i, rootScope, innermostFn);
      if (exportedDecl && exportedDecl.hasConflict) {
        edits.push({
          start: exportedDecl.reexportStart,
          end: exportedDecl.reexportEnd,
          replacement: "",
        });
        const specifiers = exportedDecl.names.map((name) => {
          const alias = renames.get(name);
          return alias !== undefined ? `${alias} as ${name}` : name;
        });
        trailingExports.push(`export { ${specifiers.join(", ")} };`);
      }
      continue;
    }

    if (tok.isType || skipExportFromIndices.has(i)) continue;
    if (tok.type !== tt.name && tok.type !== tt.jsxName) continue;

    const name = tokenText(source, tok);
    const alias = renames.get(name);
    if (alias === undefined) continue;

    const role = tok.identifierRole;

    if (role === IdentifierRole.TopLevelDeclaration) {
      edits.push({ start: tok.start, end: tok.end, replacement: alias });
      continue;
    }
    if (role === IdentifierRole.ObjectShorthandTopLevelDeclaration) {
      edits.push({ start: tok.start, end: tok.end, replacement: `${name}: ${alias}` });
      continue;
    }
    if (role === IdentifierRole.FunctionScopedDeclaration && innermostFn[i] === rootScope) {
      edits.push({ start: tok.start, end: tok.end, replacement: alias });
      continue;
    }
    if (
      role === IdentifierRole.ObjectShorthandFunctionScopedDeclaration &&
      innermostFn[i] === rootScope
    ) {
      edits.push({ start: tok.start, end: tok.end, replacement: `${name}: ${alias}` });
      continue;
    }
    if (role === IdentifierRole.ImportDeclaration) {
      const prev = tokens[i - 1];
      const next = tokens[i + 1];
      const isNamedSpecifier =
        prev !== undefined &&
        (prev.type === tt.braceL || prev.type === tt.comma) &&
        next !== undefined &&
        (next.type === tt.comma || next.type === tt.braceR);
      edits.push({
        start: tok.start,
        end: tok.end,
        replacement: isNamedSpecifier ? `${name} as ${alias}` : alias,
      });
      continue;
    }
    if (role === IdentifierRole.ExportAccess) {
      const next = tokens[i + 1];
      const hasAs = next !== undefined && next.type === tt.name && tokenText(source, next) === "as";
      edits.push({
        start: tok.start,
        end: tok.end,
        replacement: hasAs ? alias : `${alias} as ${name}`,
      });
      continue;
    }
    if (role === IdentifierRole.Access || role === IdentifierRole.ObjectShorthand) {
      if (isTokenShadowed(i, name, shadowRanges)) continue;
      edits.push({
        start: tok.start,
        end: tok.end,
        replacement: role === IdentifierRole.ObjectShorthand ? `${name}: ${alias}` : alias,
      });
    }
  }

  if (edits.length === 0 && trailingExports.length === 0) return source;

  edits.sort((a, b) => b.start - a.start);
  let rewritten = source;
  for (const edit of edits) {
    rewritten = `${rewritten.slice(0, edit.start)}${edit.replacement}${rewritten.slice(edit.end)}`;
  }
  if (trailingExports.length > 0) {
    rewritten = `${rewritten}\n${trailingExports.join("\n")}\n`;
  }
  return rewritten;
}
