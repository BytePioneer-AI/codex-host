import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { LOCAL_CREDENTIAL } from "../src/auth.ts";
import { RequestTrust } from "../src/request-trust.ts";
import { serveShellActiveWork } from "../src/shell-active-work.ts";

test("reports running tasks only to this computer and fails closed without a Host answer", async (t) => {
  let status: () => unknown = () => ({ status: null, runningTaskCount: 2 });
  const host = {
    realtime: {
      request: async (method: string) => {
        assert.equal(method, "codexhost/update/status");
        return status();
      },
    },
  } as never;
  let auth = { credential: LOCAL_CREDENTIAL, local: true };
  const server = createServer((request, response) => {
    void serveShellActiveWork(host, new RequestTrust(), request, response, true, auth);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const ask = (headers: Record<string, string> = { authorization: "Bearer local" }) =>
    fetch(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`, { headers });

  assert.deepEqual(await (await ask()).json(), { active: true });
  status = () => ({ status: null });
  assert.deepEqual(await (await ask()).json(), { active: false });
  status = () => {
    throw new Error("offline");
  };
  assert.equal((await ask()).status, 503);

  assert.equal((await ask({})).status, 403);
  auth = { credential: "paired-device", local: false };
  assert.equal((await ask()).status, 403);
});
