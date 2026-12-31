import { describe, expect, it } from "vitest";
import { transpileJsxToJs } from "../src/artifact-jsx-transpiler.js";

function executeModule(code: string, deps: Record<string, unknown> = {}) {
  const mod = { exports: {} as Record<string, unknown> };
  const req = (spec: string) => {
    if (spec === "react/jsx-runtime") {
      return {
        jsx: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
        jsxs: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
        Fragment: Symbol("Fragment"),
      };
    }
    if (spec in deps) return deps[spec];
    throw new Error(`Unexpected require: ${spec}`);
  };
  const fn = new Function("__require", "__exports", "__module", code) as (
    r: typeof req,
    e: Record<string, unknown>,
    m: typeof mod,
  ) => void;
  fn(req, mod.exports, mod);
  return mod.exports;
}

describe("artifact-jsx-transpiler", () => {
  it.each([
    'const ratio = 1 / 2; import { x } from "./dep"; export default x;',
    'const ratio = 0.5 / 2; import { x } from "./dep"; export default x;',
    'const ratio = .5 / 2; import { x } from "./dep"; export default x;',
    'const ratio = 1e-3 / 2; import { x } from "./dep"; export default x;',
    'const ratio = 0xff / 2; import { x } from "./dep"; export default x;',
    'const ratio = 1_000n / 2n; import { x } from "./dep"; export default x;',
  ])("extracts static imports after numeric division: %s", (source) => {
    const result = transpileJsxToJs(source, "App.tsx");
    expect(result.imports).toEqual(["./dep"]);
  });

  it("renames top-level module/exports/require bindings without SyntaxError or TDZ errors", () => {
    const source = `
const module = 1;
const exports = 2;
const require = (s: string) => \`user:\${s}\`;
export default function App() {
  return <p data-m={module} data-e={exports}>{require("ok")}</p>;
}
`;
    const result = transpileJsxToJs(source, "App.tsx");
    const modExports = executeModule(result.code);
    const App = modExports.default as () => {
      type: string;
      props: Record<string, unknown>;
    };
    expect(App()).toEqual({
      type: "p",
      props: { "data-m": 1, "data-e": 2, children: "user:ok" },
    });
  });

  it("preserves export names, shorthand properties, destructuring, imports, and inner shadowing", () => {
    const source = `
import { module as importedMod } from "./m";
export const module = importedMod + 1;
export const { exports } = { exports: 10 };
export let require = 20;
export const obj = { module, exports, require, raw: "module" };
export function bump() {
  require += 5;
}
export function shadowed(module: number) {
  const exports = module * 2;
  return { module, exports };
}
export const innerBlock = () => {
  {
    const module = 99;
    return module;
  }
};
`;
    const result = transpileJsxToJs(source, "App.tsx");
    expect(result.imports).toEqual(["./m"]);
    const modExports = executeModule(result.code, { "./m": { module: 4 } });
    expect(modExports.module).toBe(5);
    expect(modExports.exports).toBe(10);
    expect(modExports.require).toBe(20);
    expect(modExports.obj).toEqual({ module: 5, exports: 10, require: 20, raw: "module" });
    (modExports.bump as () => void)();
    expect(modExports.require).toBe(25);
    expect((modExports.shadowed as (n: number) => unknown)(7)).toEqual({ module: 7, exports: 14 });
    expect((modExports.innerBlock as () => number)()).toBe(99);
  });

  it("handles hoisted var, named import specifiers, export clauses, JSX member tags, and TS types", () => {
    const source = `
import { module } from "./m";
type exports = { readonly module: number };
export const typed: exports = { module: 1 };
if (true) {
  var require = "hoisted";
}
export const readHoisted = () => require;
const Box = { Panel: (p: { module: string; children?: unknown }) => p };
export { module as reexportedModule };
export { exports as passthrough } from "./other";
export const el = <Box.Panel module="attr" />;
`;
    const result = transpileJsxToJs(source, "App.tsx");
    expect(result.imports).toEqual(["./m", "./other"]);
    const modExports = executeModule(result.code, {
      "./m": { module: 42 },
      "./other": { exports: "from-other" },
    });
    expect(modExports.reexportedModule).toBe(42);
    expect((modExports.readHoisted as () => string)()).toBe("hoisted");
    expect(modExports.passthrough).toBe("from-other");
    expect(modExports.typed).toEqual({ module: 1 });
    expect(modExports.el).toMatchObject({ props: { module: "attr" } });
  });

  it("keeps CommonJS free references untouched when no top-level declaration shadows them", () => {
    const source = `
module.exports = { ok: true, loaded: require("./dep") };
`;
    const result = transpileJsxToJs(source, "cjs.js");
    expect(result.imports).toEqual(["./dep"]);
    expect(executeModule(result.code, { "./dep": 123 })).toEqual({ ok: true, loaded: 123 });
  });

  it("avoids collision with existing __ch_user_module identifier", () => {
    const source = `
const __ch_user_module = "existing";
const module = "shadow";
export default function value() {
  return __ch_user_module + ":" + module;
}
`;
    const result = transpileJsxToJs(source, "App.ts");
    const modExports = executeModule(result.code);
    expect((modExports.default as () => string)()).toBe("existing:shadow");
  });

  it("handles export default function named module/exports/require", () => {
    const source = `
export default function module() {
  return 7;
}
`;
    const result = transpileJsxToJs(source, "App.ts");
    const modExports = executeModule(result.code);
    expect((modExports.default as () => number)()).toBe(7);
  });

  it("handles export const with multiple declarators and ASI newline boundaries", () => {
    const source = `
export const a = 1, module = 2
const exports = a + module
export { exports }
`;
    const result = transpileJsxToJs(source, "App.ts");
    const modExports = executeModule(result.code);
    expect(modExports.a).toBe(1);
    expect(modExports.module).toBe(2);
    expect(modExports.exports).toBe(3);
  });
});
