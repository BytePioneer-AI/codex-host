/**
 * Build-time AST Vite plugin that splits pure bilingual (`zh` + `en`) locale
 * registrations (`ctx.locale.register(NS, { zh, en })`) into on-demand lazy
 * imports (`?dsh-locale=zh` / `?dsh-locale=en`) grouped into single per-language
 * chunks (`locale-zh` / `locale-en`).
 *
 * Only transforms call sites where both identifiers come from the same local
 * `.ts` file exporting top-level `zh` and `en` constants and neither identifier
 * is referenced elsewhere as a runtime value.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import ts from "typescript";
import type { Plugin } from "vite";

const LOCALE_QUERY = /\?dsh-locale=(zh|en)$/u;

interface ImportedBinding {
  readonly specifier: string;
  readonly importedName: string;
  readonly localName: string;
  readonly importDecl: ts.ImportDeclaration;
  readonly specifierNode: ts.ImportSpecifier;
}

function hasTopLevelZhEnExports(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  const source = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  let hasZh = false;
  let hasEn = false;
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isExported = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    if (!isExported) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name)) {
        if (decl.name.text === "zh") hasZh = true;
        if (decl.name.text === "en") hasEn = true;
      }
    }
  }
  return hasZh && hasEn;
}

function stripOppositeLocaleExport(filePath: string, keep: "zh" | "en"): string {
  const drop = keep === "zh" ? "en" : "zh";
  const source = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isExported = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    if (!isExported) continue;
    const names = stmt.declarationList.declarations
      .map((d) => (ts.isIdentifier(d.name) ? d.name.text : undefined))
      .filter((n): n is string => n !== undefined);
    if (names.length === 1 && names[0] === drop) {
      edits.push({
        start: stmt.getStart(sf),
        end: stmt.getEnd(),
        text: `export const ${drop} = undefined as never;`,
      });
    }
  }
  if (edits.length === 0) return source;
  let output = source;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    output = output.slice(0, edit.start) + edit.text + output.slice(edit.end);
  }
  return output;
}

function isInTypePosition(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent;
  while (current !== undefined) {
    if (
      ts.isTypeNode(current) ||
      ts.isTypeAliasDeclaration(current) ||
      ts.isInterfaceDeclaration(current) ||
      ts.isTypeParameterDeclaration(current)
    ) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

function isPropertyAccessProperty(node: ts.Identifier): boolean {
  return ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
}

function isPropertyAssignmentKey(node: ts.Identifier): boolean {
  return ts.isPropertyAssignment(node.parent) && node.parent.name === node;
}

export function splitBilingualLocales(): Plugin {
  const verifiedFiles = new Map<string, boolean>();
  const isPureBilingualFile = (absPath: string): boolean => {
    const cached = verifiedFiles.get(absPath);
    if (cached !== undefined) return cached;
    const ok = hasTopLevelZhEnExports(absPath);
    verifiedFiles.set(absPath, ok);
    return ok;
  };

  return {
    name: "dsh-split-bilingual-locales",
    enforce: "pre",
    async resolveId(source, importer) {
      const match = LOCALE_QUERY.exec(source);
      if (match === null) return null;
      const clean = source.slice(0, match.index);
      const resolved = await this.resolve(clean, importer, { skipSelf: true });
      if (resolved === null) return null;
      return `${resolved.id.split("?")[0]}?dsh-locale=${match[1]}`;
    },
    load(id) {
      const match = LOCALE_QUERY.exec(id);
      if (match === null) return null;
      const filePath = id.slice(0, match.index);
      const keep = match[1] as "zh" | "en";
      this.addWatchFile(filePath);
      return stripOppositeLocaleExport(filePath, keep);
    },
    transform(code, id) {
      if (id.includes("?") || (!id.endsWith(".ts") && !id.endsWith(".tsx"))) return null;
      if (!code.includes("locale.register(")) return null;
      if (!id.includes("/packages/client/")) return null;

      const sf = ts.createSourceFile(
        id,
        code,
        ts.ScriptTarget.Latest,
        true,
        id.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );

      // Index all value named imports from relative files.
      const bindings = new Map<string, ImportedBinding>();
      for (const stmt of sf.statements) {
        if (!ts.isImportDeclaration(stmt) || stmt.importClause?.isTypeOnly) continue;
        if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue;
        const spec = stmt.moduleSpecifier.text;
        if (!spec.startsWith(".")) continue;
        const named = stmt.importClause?.namedBindings;
        if (named === undefined || !ts.isNamedImports(named)) continue;
        for (const elem of named.elements) {
          if (elem.isTypeOnly) continue;
          const importedName = (elem.propertyName ?? elem.name).text;
          const localName = elem.name.text;
          bindings.set(localName, {
            specifier: spec,
            importedName,
            localName,
            importDecl: stmt,
            specifierNode: elem,
          });
        }
      }
      if (bindings.size === 0) return null;

      // Count runtime value references to each imported identifier.
      const refCounts = new Map<string, number>();
      const countRefs = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node)) return;
        if (
          ts.isIdentifier(node) &&
          bindings.has(node.text) &&
          !isInTypePosition(node) &&
          !isPropertyAccessProperty(node) &&
          !isPropertyAssignmentKey(node)
        ) {
          refCounts.set(node.text, (refCounts.get(node.text) ?? 0) + 1);
        }
        ts.forEachChild(node, countRefs);
      };
      countRefs(sf);

      const edits: Array<{ start: number; end: number; text: string }> = [];
      const removedSpecifiers = new Map<ts.ImportDeclaration, Set<ts.ImportSpecifier>>();

      const visitCalls = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "register" &&
          ts.isPropertyAccessExpression(node.expression.expression) &&
          node.expression.expression.name.text === "locale" &&
          node.arguments.length === 2
        ) {
          const objArg = node.arguments[1];
          if (
            objArg !== undefined &&
            ts.isObjectLiteralExpression(objArg) &&
            objArg.properties.length === 2
          ) {
            let zhLocal: string | undefined;
            let enLocal: string | undefined;
            for (const prop of objArg.properties) {
              if (ts.isShorthandPropertyAssignment(prop)) {
                if (prop.name.text === "zh") zhLocal = prop.name.text;
                if (prop.name.text === "en") enLocal = prop.name.text;
              } else if (
                ts.isPropertyAssignment(prop) &&
                ts.isIdentifier(prop.name) &&
                ts.isIdentifier(prop.initializer)
              ) {
                if (prop.name.text === "zh") zhLocal = prop.initializer.text;
                if (prop.name.text === "en") enLocal = prop.initializer.text;
              }
            }
            if (zhLocal !== undefined && enLocal !== undefined) {
              const zhBind = bindings.get(zhLocal);
              const enBind = bindings.get(enLocal);
              if (
                zhBind !== undefined &&
                enBind !== undefined &&
                zhBind.specifier === enBind.specifier &&
                zhBind.importedName === "zh" &&
                enBind.importedName === "en" &&
                (refCounts.get(zhLocal) ?? 0) === 1 &&
                (refCounts.get(enLocal) ?? 0) === 1
              ) {
                const absTarget = resolve(dirname(id), zhBind.specifier);
                if (isPureBilingualFile(absTarget)) {
                  const nsText = code.slice(
                    node.arguments[0]!.getStart(sf),
                    node.arguments[0]!.getEnd(),
                  );
                  const calleeBase = code.slice(
                    node.expression.expression.getStart(sf),
                    node.expression.expression.getEnd(),
                  );
                  const zhSpec = JSON.stringify(`${zhBind.specifier}?dsh-locale=zh`);
                  const enSpec = JSON.stringify(`${enBind.specifier}?dsh-locale=en`);
                  edits.push({
                    start: node.getStart(sf),
                    end: node.getEnd(),
                    text:
                      `${calleeBase}.registerLazy(${nsText}, { ` +
                      `zh: () => import(${zhSpec}).then((m) => m.zh), ` +
                      `en: () => import(${enSpec}).then((m) => m.en) })`,
                  });
                  for (const bind of [zhBind, enBind]) {
                    let set = removedSpecifiers.get(bind.importDecl);
                    if (set === undefined) {
                      set = new Set();
                      removedSpecifiers.set(bind.importDecl, set);
                    }
                    set.add(bind.specifierNode);
                  }
                }
              }
            }
          }
        }
        ts.forEachChild(node, visitCalls);
      };
      visitCalls(sf);

      if (edits.length === 0) return null;

      // Rewrite affected import statements, removing only the converted value specifiers.
      for (const [decl, toRemove] of removedSpecifiers) {
        const named = decl.importClause?.namedBindings;
        if (named === undefined || !ts.isNamedImports(named)) continue;
        const remaining = named.elements.filter((elem) => !toRemove.has(elem));
        if (remaining.length === 0 && decl.importClause?.name === undefined) {
          edits.push({ start: decl.getStart(sf), end: decl.getEnd(), text: "" });
        } else {
          const parts = remaining.map((elem) => code.slice(elem.getStart(sf), elem.getEnd()));
          const defaultPart =
            decl.importClause?.name !== undefined ? `${decl.importClause.name.text}, ` : "";
          const specText = code.slice(
            decl.moduleSpecifier.getStart(sf),
            decl.moduleSpecifier.getEnd(),
          );
          edits.push({
            start: decl.getStart(sf),
            end: decl.getEnd(),
            text: `import ${defaultPart}{ ${parts.join(", ")} } from ${specText};`,
          });
        }
      }

      let output = code;
      for (const edit of edits.sort((a, b) => b.start - a.start)) {
        output = output.slice(0, edit.start) + edit.text + output.slice(edit.end);
      }
      return { code: output, map: null };
    },
  };
}
