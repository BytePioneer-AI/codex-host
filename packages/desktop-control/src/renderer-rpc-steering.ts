import { findNativeRpcControllerOwners } from "./renderer-native-rpc-discovery.js";
import { findRendererAppScopeStore } from "./renderer-host-rpc-discovery.js";

interface Client {
  command(method: string, params?: Record<string, unknown>): Promise<unknown>;
  evaluate<T>(expression: string): Promise<T>;
}
interface Remote {
  objectId?: string;
  type?: string;
  description?: string;
  value?: unknown;
}
interface Evaluation {
  result: Remote;
  exceptionDetails?: unknown;
}

const RETRY_BASE_MS = 5_000;
const MAX_DISCOVERY_ATTEMPTS = 3;
const DISCOVERY_LEASE_MS = 60_000;
const MAX_UNCLAIMED_RESERVATIONS = 32;
const UNCLAIMED_RESERVATION_TTL_MS = 10 * 60_000;

// A page can outlive its CDP client. Retain recent lost receipts across pages,
// but bound the history of requests that may never have reached a live Realm.
const unclaimedReservations = new Map<string, number>();

/** The Controller reconciles every monitor tick and discovery walks the heap, so failures back
 * off. A failure keeps external submission gated and must not tear down the Renderer Session:
 * official Codex submission does not depend on this binding. */
export async function installRendererRpcSteeringDirect(
  client: Client,
  now: () => number = Date.now,
): Promise<boolean> {
  try {
    const token = crypto.randomUUID();
    const time = now();
    for (const [pending, expiresAt] of unclaimedReservations) {
      if (time >= expiresAt) unclaimedReservations.delete(pending);
    }
    // The page owns the budget so a new document or Realm permits discovery again.
    let reservation: { attempt: number; recovered: string | null };
    try {
      reservation = await client.evaluate<typeof reservation>(`(() => {
      const previous = window.__codexhostRpcSteeringDiscoveryV1;
      let recovered = null;
      if (previous && ${JSON.stringify([...unclaimedReservations.keys()])}.includes(previous.token)) {
        recovered = previous.token;
        if (!previous.refunded) {
          previous.attempts--;
          previous.nextAt = 0;
          previous.refunded = true;
        }
      }
      const steering = window.__codexhostRpcSteeringV1;
      if (steering && steering.controller.forHost === steering.forHost) return { attempt: 0, recovered };
      steering?.release();
      const routing=window.__codexhostHostRoutingV1;
      const needed = ['local', ...(routing?.knownHostIds?.() ?? [])].some(
        id => routing?.forHost(id)?.manager.kind === 'main-process-rpc'
      );
      if (!needed) return { attempt: 0, recovered };
      const time = ${time};
      if (previous && (previous.attempts >= ${MAX_DISCOVERY_ATTEMPTS} || time < previous.nextAt)) return { attempt: 0, recovered };
      const attempts = previous ? previous.attempts + 1 : 1;
      window.__codexhostRpcSteeringDiscoveryV1 = {
        attempts, token: ${JSON.stringify(token)}, nextAt: time + ${DISCOVERY_LEASE_MS}
      };
      return { attempt: attempts, recovered };
    })()`);
    } catch {
      // A reservation is provisional until the Controller receives the reply.
      // No discovery can start for a token whose receipt was lost.
      unclaimedReservations.set(token, now() + UNCLAIMED_RESERVATION_TTL_MS);
      if (unclaimedReservations.size > MAX_UNCLAIMED_RESERVATIONS) {
        const oldest = unclaimedReservations.keys().next().value;
        if (oldest !== undefined) unclaimedReservations.delete(oldest);
      }
      return false;
    }
    const { attempt, recovered } = reservation;
    if (recovered !== null) unclaimedReservations.delete(recovered);
    if (!attempt) return false;
    try {
      await discoverAndInstall(client, token);
      return true;
    } catch (error) {
      console.error(
        `codexhost native steering discovery failed (attempt ${attempt}):`,
        error instanceof Error ? error.message : String(error),
      );
      const delay = RETRY_BASE_MS * 2 ** (attempt - 1);
      const backoff = `(() => {
        const discovery = window.__codexhostRpcSteeringDiscoveryV1;
        if (discovery?.token !== ${JSON.stringify(token)}) return false;
        discovery.nextAt = ${now() + delay};
        return true;
      })()`;
      // Retry only the token-guarded write, keeping the original deadline.
      // If both writes fail, the page's discovery lease remains the fallback.
      await client
        .evaluate(backoff)
        .catch(() => client.evaluate(backoff))
        .catch(() => undefined);
      return false;
    }
  } catch {
    return false;
  }
}

/** Locate the already-owned UI Controller through its snapshot closure. This
 * works across ES-module and bundler layouts without importing native code. */
async function discoverAndInstall(client: Client, token: string): Promise<void> {
  const group = `codexhost-rpc-steering-${crypto.randomUUID()}`;
  const command = <T>(method: string, params: Record<string, unknown>): Promise<T> =>
    client.command(method, params) as Promise<T>;
  const call = (
    objectId: string,
    functionDeclaration: string,
    args: { objectId?: string }[] = [],
  ) =>
    command<Evaluation>("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration,
      arguments: args,
      objectGroup: group,
      returnByValue: true,
    });
  try {
    const owners = await findNativeRpcControllerOwners(client, group);
    if (!owners) throw new Error("Native RPC Controller is unavailable");
    const controllers: string[] = [];
    for (const owner of owners) {
      // The Controller and scope must be native objects in this exact Realm.
      const root = await call(
        owner.scope,
        `function(){let node=this.node;const seen=new Set();while(node?.parent&&!seen.has(node.parent)&&seen.size<100){seen.add(node);node=node.parent}return (${findRendererAppScopeStore.toString()})(document)===node}`,
      );
      if (root.result.value === true) controllers.push(owner.controller);
    }
    if (controllers.length !== 1) throw new Error("Native RPC Controller is missing or ambiguous");
    const result = await call(
      controllers[0] as string,
      `function(){
        const token = ${JSON.stringify(token)};
        if (window.__codexhostRpcSteeringDiscoveryV1?.token !== token) return false;
        if (window.__codexhostInstallRpcSteeringV1?.(this) !== true) return false;
        // Clear the budget in the same evaluation as installation, even if CDP later fails.
        if (window.__codexhostRpcSteeringDiscoveryV1?.token === token)
          delete window.__codexhostRpcSteeringDiscoveryV1;
        return true;
      }`,
    );
    if (result.exceptionDetails || result.result.value !== true)
      throw new Error("Native RPC steering installation failed");
  } finally {
    await client
      .command("Runtime.releaseObjectGroup", { objectGroup: group })
      .catch(() => undefined);
  }
}
