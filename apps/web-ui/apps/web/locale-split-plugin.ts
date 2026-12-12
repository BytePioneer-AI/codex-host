/**
 * Build-time AST Vite plugin that splits bilingual (`zh` + `en`) locale
 * registrations (`ctx.locale.register(NS, { zh, en })`) into on-demand lazy
 * imports (`?dsh-locale=zh` / `?dsh-locale=en`) grouped by loading tier.
 *
 * - Tier-0 core locales load eagerly in `locale-zh` / `locale-en`.
 * - Deferred plugins (Settings, Shortcuts, Subagent, Plan, Right Sidebar,
 *   Files, DocumentPreview/PDF/Excel, Terminal, Browser) stay in their own
 *   feature locale chunks and never inflate Tier-0 `locale-zh` / `locale-en`.
 * - Lazy secondary-page namespaces inside `ui-codexhost` (GroupChat, Roles,
 *   Git) are deferred past first paint so `awaitActiveLocale()` never blocks
 *   initial render on unopened features.
 * - `ui-codexhost/src/client/locales.ts` is partitioned into Tier-0 core keys
 *   (`tier=core`, bundled in `locale-{zh,en}`) and lazy Settings/Connect/Plugins
 *   keys (`tier=deferred`, bundled in `locale-settings-{zh,en}` and merged after
 *   first paint while preserving full language-switching semantics).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import ts from "typescript";
import type { Plugin } from "vite";

const LOCALE_QUERY = /\?dsh-locale=(zh|en)(?:&(.*))?$/u;

/** Secondary-page locale files whose registration is deferred past first paint. */
const POST_PAINT_DEFERRED_LOCALE_SUFFIXES: readonly string[] = [
  "/packages/client/ui-codexhost/src/client/groups/locales.ts",
  "/packages/client/ui-codexhost/src/client/roles/locales.ts",
  "/packages/client/ui-codexhost/src/client/git/git-locales.ts",
];

/** Tier-partitioned monolith locale file (core keys eager, settings/connect/plugins keys deferred). */
const TIERED_CODEXHOST_LOCALE_SUFFIX = "/packages/client/ui-codexhost/src/client/locales.ts";

/**
 * Key prefixes in `ui-codexhost/src/client/locales.ts` belonging exclusively to
 * lazy Settings / Connect / Plugins / RemoteWorkspace / Import surfaces.
 */
const CODEXHOST_DEFERRED_KEY_PREFIXES: readonly string[] = [
  "remotePeers.",
  "extensions.",
  "connectDevices.",
  "voiceSettings.",
  "desktop.",
  "pwa.",
  "wallpaper.",
  "import.",
  "notifications.",
  "codexDesktop.",
  "android.",
  "remoteWorkspace.",
];

interface ImportedBinding {
  readonly specifier: string;
  readonly importedName: string;
  readonly localName: string;
  readonly importDecl: ts.ImportDeclaration;
  readonly specifierNode: ts.ImportSpecifier;
}

interface ParsedLocaleQuery {
  readonly filePath: string;
  readonly lang: "zh" | "en";
  readonly keepName: string;
  readonly dropName: string;
  readonly tier: "core" | "deferred" | undefined;
}

function parseLocaleQuery(id: string): ParsedLocaleQuery | undefined {
  const match = LOCALE_QUERY.exec(id);
  if (match === null) return undefined;
  const filePath = id.slice(0, match.index);
  const lang = match[1] as "zh" | "en";
  const params = new URLSearchParams(match[2] ?? "");
  const keepName = params.get("keep") ?? lang;
  const dropName = params.get("drop") ?? (lang === "zh" ? "en" : "zh");
  const rawTier = params.get("tier");
  const tier = rawTier === "core" || rawTier === "deferred" ? rawTier : undefined;
  return { filePath, lang, keepName, dropName, tier };
}

function normalizePath(filePath: string): string {
  return filePath.replaceAll("\\", "/");
}

function isPostPaintDeferredLocaleFile(absPath: string): boolean {
  const normalized = normalizePath(absPath);
  return POST_PAINT_DEFERRED_LOCALE_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function isTieredCodexhostLocaleFile(absPath: string): boolean {
  return normalizePath(absPath).endsWith(TIERED_CODEXHOST_LOCALE_SUFFIX);
}

function isDeferredCodexhostKey(key: string): boolean {
  return CODEXHOST_DEFERRED_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function hasTopLevelExports(filePath: string, expectedNames: readonly [string, string]): boolean {
  if (!existsSync(filePath)) return false;
  const source = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const found = new Set<string>();
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isExported = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    if (!isExported) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name)) found.add(decl.name.text);
    }
  }
  return found.has(expectedNames[0]) && found.has(expectedNames[1]);
}

function unwrapObjectLiteral(
  expr: ts.Expression | undefined,
): ts.ObjectLiteralExpression | undefined {
  let current = expr;
  while (
    current !== undefined &&
    (ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isParenthesizedExpression(current))
  ) {
    current = current.expression;
  }
  return current !== undefined && ts.isObjectLiteralExpression(current) ? current : undefined;
}

function propertyKeyName(name: ts.PropertyName): string | undefined {
  if (
    ts.isStringLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name) ||
    ts.isIdentifier(name)
  ) {
    return name.text;
  }
  return undefined;
}

function transformLocaleModule(
  filePath: string,
  keepName: string,
  dropName: string,
  tier: "core" | "deferred" | undefined,
): string {
  const source = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const edits: Array<{ start: number; end: number; text: string }> = [];

  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isExported = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    if (!isExported) continue;
    const decls = stmt.declarationList.declarations;
    if (decls.length !== 1) continue;
    const decl = decls[0]!;
    if (!ts.isIdentifier(decl.name)) continue;
    const exportName = decl.name.text;

    if (exportName === dropName) {
      edits.push({
        start: stmt.getStart(sf),
        end: stmt.getEnd(),
        text: `export const ${dropName} = undefined as never;`,
      });
      continue;
    }

    if (exportName === keepName && tier !== undefined) {
      const obj = unwrapObjectLiteral(decl.initializer);
      if (obj !== undefined) {
        const selectedProps: string[] = [];
        for (const prop of obj.properties) {
          if (!ts.isPropertyAssignment(prop)) {
            if (tier === "core") selectedProps.push(source.slice(prop.getStart(sf), prop.getEnd()));
            continue;
          }
          const key = propertyKeyName(prop.name);
          const deferred = key !== undefined && isDeferredCodexhostKey(key);
          if ((tier === "deferred" && deferred) || (tier === "core" && !deferred)) {
            selectedProps.push(source.slice(prop.getStart(sf), prop.getEnd()));
          }
        }
        edits.push({
          start: stmt.getStart(sf),
          end: stmt.getEnd(),
          text: `export const ${keepName} = {\n${selectedProps.join(",\n")}\n} as const;`,
        });
      }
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

function buildLocaleSpecifier(
  specifier: string,
  lang: "zh" | "en",
  keepName: string,
  dropName: string,
  tier?: "core" | "deferred",
): string {
  const parts: string[] = [`dsh-locale=${lang}`];
  if (keepName !== lang || dropName !== (lang === "zh" ? "en" : "zh")) {
    parts.push(`keep=${keepName}`, `drop=${dropName}`);
  }
  if (tier !== undefined) parts.push(`tier=${tier}`);
  return JSON.stringify(`${specifier}?${parts.join("&")}`);
}

function buildRegisterLazyCall(
  calleeBase: string,
  nsText: string,
  specifier: string,
  zhExport: string,
  enExport: string,
  absTarget: string,
): string {
  if (isTieredCodexhostLocaleFile(absTarget)) {
    const coreZhSpec = buildLocaleSpecifier(specifier, "zh", zhExport, enExport, "core");
    const coreEnSpec = buildLocaleSpecifier(specifier, "en", enExport, zhExport, "core");
    const defZhSpec = buildLocaleSpecifier(specifier, "zh", zhExport, enExport, "deferred");
    const defEnSpec = buildLocaleSpecifier(specifier, "en", enExport, zhExport, "deferred");
    return (
      `(() => { ` +
      `const _loc = ${calleeBase}; ` +
      `const _ns = ${nsText}; ` +
      `let _disposed = false; ` +
      `let _deferred = false; ` +
      `const _core = { ` +
      `zh: () => import(${coreZhSpec}).then((m) => m.${zhExport}), ` +
      `en: () => import(${coreEnSpec}).then((m) => m.${enExport}) }; ` +
      `const _extra = { ` +
      `zh: () => import(${defZhSpec}).then((m) => m.${zhExport}), ` +
      `en: () => import(${defEnSpec}).then((m) => m.${enExport}) }; ` +
      `const _fullCache = new Map(); ` +
      `const _loadFull = (lang) => { ` +
      `let p = _fullCache.get(lang); ` +
      `if (!p) { ` +
      `p = Promise.all([_core[lang](), _extra[lang]()]).then(([c, d]) => ({ ...c, ...d })); ` +
      `_fullCache.set(lang, p); ` +
      `} ` +
      `return p; }; ` +
      `let _disposeReg = _loc.registerLazy(_ns, { ` +
      `zh: () => (_deferred ? _loadFull("zh") : _core.zh()), ` +
      `en: () => (_deferred ? _loadFull("en") : _core.en()) }); ` +
      `let _raf; let _timer; ` +
      `const _hydrate = () => { ` +
      `if (_disposed) return; ` +
      `_deferred = true; ` +
      `const _active = _loc.getLocale().active.toLowerCase().startsWith("zh") ? "zh" : "en"; ` +
      `const _other = _active === "zh" ? "en" : "zh"; ` +
      `void _loadFull(_active).then((dict) => { ` +
      `if (_disposed) return; ` +
      `_disposeReg(); ` +
      `const _d1 = _loc.register(_ns, _active, dict); ` +
      `const _d2 = _loc.registerLazy(_ns, { [_other]: () => _loadFull(_other) }); ` +
      `_disposeReg = () => { _d2(); _d1(); }; ` +
      `}).catch(() => {}); }; ` +
      `if (typeof requestAnimationFrame === "function") { ` +
      `_raf = requestAnimationFrame(() => { _timer = setTimeout(_hydrate, 0); }); ` +
      `} else { _timer = setTimeout(_hydrate, 0); } ` +
      `return () => { ` +
      `_disposed = true; ` +
      `if (_raf !== undefined && typeof cancelAnimationFrame === "function") cancelAnimationFrame(_raf); ` +
      `if (_timer !== undefined) clearTimeout(_timer); ` +
      `_disposeReg(); }; ` +
      `})()`
    );
  }

  const zhSpec = buildLocaleSpecifier(specifier, "zh", zhExport, enExport);
  const enSpec = buildLocaleSpecifier(specifier, "en", enExport, zhExport);
  const lazyCall =
    `${calleeBase}.registerLazy(${nsText}, { ` +
    `zh: () => import(${zhSpec}).then((m) => m.${zhExport}), ` +
    `en: () => import(${enSpec}).then((m) => m.${enExport}) })`;

  if (isPostPaintDeferredLocaleFile(absTarget)) {
    return (
      `(() => { ` +
      `let _disposed = false; ` +
      `let _disposeReg; let _raf; let _timer; ` +
      `const _run = () => { if (_disposed) return; _disposeReg = ${lazyCall}; }; ` +
      `if (typeof requestAnimationFrame === "function") { ` +
      `_raf = requestAnimationFrame(() => { _timer = setTimeout(_run, 0); }); ` +
      `} else { _timer = setTimeout(_run, 0); } ` +
      `return () => { ` +
      `_disposed = true; ` +
      `if (_raf !== undefined && typeof cancelAnimationFrame === "function") cancelAnimationFrame(_raf); ` +
      `if (_timer !== undefined) clearTimeout(_timer); ` +
      `_disposeReg?.(); }; ` +
      `})()`
    );
  }

  return lazyCall;
}

export function splitBilingualLocales(): Plugin {
  const verifiedFiles = new Map<string, boolean>();
  const isPureBilingualFile = (absPath: string, names: readonly [string, string]): boolean => {
    const cacheKey = `${absPath}\0${names[0]}\0${names[1]}`;
    const cached = verifiedFiles.get(cacheKey);
    if (cached !== undefined) return cached;
    const ok = hasTopLevelExports(absPath, names);
    verifiedFiles.set(cacheKey, ok);
    return ok;
  };

  return {
    name: "dsh-split-bilingual-locales",
    enforce: "pre",
    async resolveId(source, importer) {
      const match = LOCALE_QUERY.exec(source);
      if (match === null) return null;
      const clean = source.slice(0, match.index);
      const query = source.slice(match.index);
      const resolved = await this.resolve(clean, importer, { skipSelf: true });
      if (resolved === null) return null;
      return `${resolved.id.split("?")[0]}${query}`;
    },
    load(id) {
      const parsed = parseLocaleQuery(id);
      if (parsed === undefined) return null;
      this.addWatchFile(parsed.filePath);
      return transformLocaleModule(parsed.filePath, parsed.keepName, parsed.dropName, parsed.tier);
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
                zhBind.importedName !== enBind.importedName &&
                (refCounts.get(zhLocal) ?? 0) === 1 &&
                (refCounts.get(enLocal) ?? 0) === 1
              ) {
                const absTarget = resolve(dirname(id), zhBind.specifier);
                if (isPureBilingualFile(absTarget, [zhBind.importedName, enBind.importedName])) {
                  const nsText = code.slice(
                    node.arguments[0]!.getStart(sf),
                    node.arguments[0]!.getEnd(),
                  );
                  const calleeBase = code.slice(
                    node.expression.expression.getStart(sf),
                    node.expression.expression.getEnd(),
                  );
                  edits.push({
                    start: node.getStart(sf),
                    end: node.getEnd(),
                    text: buildRegisterLazyCall(
                      calleeBase,
                      nsText,
                      zhBind.specifier,
                      zhBind.importedName,
                      enBind.importedName,
                      absTarget,
                    ),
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
