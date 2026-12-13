import { afterEach, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import type { RuntimeStatus } from "@codexhost/shared-contracts";
import type { CodexSshConnection } from "../../src/codex-ssh-adapter.js";
import {
  renderRemoteCard,
  type RemoteConnectionRow,
} from "../../src/settings/remote-connections-card.js";

afterEach(() => vi.unstubAllGlobals());

it("shows Restart service for an installed SSH host when remote status RPC is unavailable", () => {
  const dom = new JSDOM("");
  vi.stubGlobal("document", dom.window.document);
  const connection: CodexSshConnection = {
    hostId: "remote-ssh-codex-managed:office",
    displayName: "Office",
    source: "codex-managed",
    sshAlias: "office",
    sshHost: "user@office",
    sshPort: 22,
    identity: null,
    autoConnect: true,
  };
  const remote: RuntimeStatus | null = null;
  const row: RemoteConnectionRow = {
    connection,
    probing: false,
    state: "connected",
    stateError: null,
    remote,
    remoteIssue: { outdated: true, message: "Remote runtime unsupported" },
    installation: "installed",
    pending: null,
    notice: null,
  };

  const card = renderRemoteCard(dom.window.document, row, null, (_cn, en) => en, vi.fn());

  expect(card.querySelector<HTMLButtonElement>('[data-action="restart"]')?.textContent).toBe(
    "Restart service",
  );
  dom.window.close();
});
