import { setTimeout as delay } from "node:timers/promises";
import type { PeerHostClient } from "./peer-host-client.ts";

/** Require an advertised address from the same live Peer that accepted activation. */
export async function enablePeerRelay(
  client: PeerHostClient,
  isCurrent: () => boolean,
  signal: AbortSignal,
  intervalMs: number,
  activate: (signal: AbortSignal) => Promise<void> = (operation) =>
    client.enableRemoteRelay(operation),
): Promise<string> {
  const check = () => {
    signal.throwIfAborted();
    if (!isCurrent()) throw new Error("Remote peer is no longer available");
  };
  check();
  if (!client.record.enabled || client.state !== "connected")
    throw new Error("Remote peer is not connected");
  if (client.manifest?.shareOrigins === undefined)
    throw new Error("Remote peer needs an update to advertise Relay addresses automatically.");
  await activate(signal);
  for (;;) {
    check();
    const refreshed = await client.probe(signal).then(
      () => true,
      () => false,
    );
    check();
    const origin =
      refreshed && client.isHttpReady
        ? client.manifest?.shareOrigins?.find(({ kind }) => kind === "relay")?.origin
        : undefined;
    if (origin !== undefined) return origin;
    await delay(intervalMs, undefined, { signal });
  }
}
