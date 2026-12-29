import { describe, expect, it, vi } from "vitest";
import { createAccountGroupDisclosure } from "../../src/settings/accounts-group-disclosure.js";

function localStorageDocument() {
  const entries = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
  };
  return { document: { defaultView: { localStorage } } as unknown as Document, entries };
}

describe("account group disclosure preference", () => {
  it("remembers only Harness IDs within the current storage and never saves search expansion", () => {
    const hostA = localStorageDocument();
    const hostB = localStorageDocument();
    const onChange = vi.fn();
    const state = createAccountGroupDisclosure(hostA.document, onChange);
    expect(state("codex", false).collapsed).toBe(false);
    state("codex", false).onToggleCollapsed!();
    state("antigravity", false).onToggleCollapsed!();
    expect(state("pi", false).collapsed).toBe(false);
    expect(state("codex", true)).toEqual({ collapsed: false });
    expect(state("antigravity", false).collapsed).toBe(true);
    expect(state("codex", false).collapsed).toBe(true);
    expect([...hostA.entries.values()]).toEqual(['["codex","antigravity"]']);

    const reopened = createAccountGroupDisclosure(hostA.document, onChange);
    expect(reopened("codex", false).collapsed).toBe(true);
    expect(reopened("antigravity", false).collapsed).toBe(true);
    expect(reopened("pi", false).collapsed).toBe(false);
    reopened("antigravity", false).onToggleCollapsed!();
    expect(reopened("codex", false).collapsed).toBe(true);
    expect(reopened("antigravity", false).collapsed).toBe(false);
    expect([...hostA.entries.values()]).toEqual(['["codex"]']);
    expect(createAccountGroupDisclosure(hostB.document, onChange)("codex", false).collapsed).toBe(
      false,
    );
    expect(hostB.entries.size).toBe(0);
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it("recovers from malformed storage and continues to toggle when storage is denied", () => {
    const host = localStorageDocument();
    const state = createAccountGroupDisclosure(host.document, () => {});
    state("pi", false).onToggleCollapsed!();
    const key = [...host.entries.keys()][0]!;
    host.entries.set(key, "invalid JSON");
    expect(createAccountGroupDisclosure(host.document, () => {})("pi", false).collapsed).toBe(
      false,
    );
    const denied = {
      defaultView: {
        get localStorage() {
          throw new Error("Storage unavailable");
        },
      },
    } as unknown as Document;
    const local = createAccountGroupDisclosure(denied, () => {});
    local("pi", false).onToggleCollapsed!();
    expect(local("pi", false).collapsed).toBe(true);
    expect(local("pi", true).collapsed).toBe(false);
    expect(local("pi", false).collapsed).toBe(true);
  });
});
