const STATE_KEY = "__codexhostNavBusFixtureState";

const bus = new Proxy(
  {},
  {
    get(_target, prop) {
      const state = Reflect.get(globalThis, STATE_KEY);
      return state && typeof state === "object" ? Reflect.get(state, prop) : undefined;
    },
  },
);

const exportsObject = {};
Object.defineProperty(exportsObject, "O1", {
  enumerable: true,
  value: bus,
});

export const __webpack_require__ = Object.assign(
  () => {
    throw new Error("Unexpected lazy runtime invocation");
  },
  { c: { navModule: { exports: exportsObject } } },
);
