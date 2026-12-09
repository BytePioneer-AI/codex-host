/** Addresses other devices can use to reach this server; they never carry a token. */
import { BlockList, isIP } from "node:net";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

import type { WebNetworkAccessUrl } from "@codexhost/shared-contracts";

/**
 * Addresses that stay within this computer, its local network, or a private overlay: loopback,
 * RFC 1918, link-local, shared 100.64.0.0/10 (Tailscale and carrier networks), IPv6 ULA (including
 * Tailscale) and IPv6 link-local. Everything else is the public internet.
 */
const LOCAL_NETWORKS = new BlockList();
for (const [network, prefix] of [
  ["127.0.0.0", 8],
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["169.254.0.0", 16],
  ["100.64.0.0", 10],
] as const) {
  LOCAL_NETWORKS.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
] as const) {
  LOCAL_NETWORKS.addSubnet(network, prefix, "ipv6");
}

/** Whether an IP address belongs to a local or private network rather than the public internet. */
export function isLocalNetworkAddress(address: string): boolean {
  let value = address.trim().toLowerCase().split("%")[0] ?? "";
  if (value.startsWith("::ffff:") && isIP(value.slice("::ffff:".length)) === 4) {
    value = value.slice("::ffff:".length);
  }
  const family = isIP(value);
  return family !== 0 && LOCAL_NETWORKS.check(value, family === 4 ? "ipv4" : "ipv6");
}

/** Tailscale hands out CGNAT addresses (100.64.0.0/10): reachable from the phone on any network. */
function isTailscale(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return a === 100 && b !== undefined && b >= 64 && b <= 127;
}

/** Host-side ends of VM and container networks; macOS names VM and Internet Sharing bridges `bridge*`. */
const VIRTUAL_INTERFACE =
  /^(?:docker|br-|virbr|vmnet|vboxnet|veth|lxcbr|cni|flannel|cali|bridge)|^vEthernet \((?:Default Switch|WSL)|VMware Network Adapter|VirtualBox Host-Only/u;

const KIND_ORDER = { tailscale: 0, lan: 1, virtual: 2 };

export function isWildcardHost(host: string): boolean {
  return host === "0.0.0.0" || host === "::";
}

export function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "::1" || host.startsWith("127.");
}

function kindOf(address: string, interfaceName: string | undefined): keyof typeof KIND_ORDER {
  if (isTailscale(address)) return "tailscale";
  return interfaceName !== undefined && VIRTUAL_INTERFACE.test(interfaceName) ? "virtual" : "lan";
}

/**
 * @param host - the listening address.
 * @param port - the listening port.
 * @param interfaces - the machine's network interfaces.
 * @returns Tailscale addresses, then LAN, then virtual; empty when the server listens only on this
 * computer. Public IP addresses are left out: the server refuses internet peers unless a public URL
 * is configured, and that URL is offered instead.
 */
export function networkAccessUrls(
  host: string,
  port: number,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): WebNetworkAccessUrl[] {
  const addresses: Array<{ address: string; name?: string }> = isWildcardHost(host)
    ? Object.entries(interfaces).flatMap(([name, entries]) =>
        (entries ?? [])
          .filter((entry) => entry.family === "IPv4" && !entry.internal)
          .map((entry) => ({ address: entry.address, name })),
      )
    : isLoopbackHost(host)
      ? []
      : [{ address: host }];
  return addresses
    .filter(({ address }) => isIP(address) === 0 || isLocalNetworkAddress(address))
    .map(({ address, name }) => ({
      kind: kindOf(address, name),
      url: `http://${address}:${String(port)}/`,
    }))
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
}

/** @returns the addresses worth printing: virtual ones only when nothing else is available. */
export function reachableNetworkUrls(urls: WebNetworkAccessUrl[]): WebNetworkAccessUrl[] {
  const reachable = urls.filter((entry) => entry.kind !== "virtual");
  return reachable.length > 0 ? reachable : urls;
}
