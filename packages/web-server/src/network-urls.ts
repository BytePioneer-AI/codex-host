/** Addresses other devices can use to reach this server; they never carry a token. */
import { BlockList, isIP } from "node:net";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

import type { WebNetworkAccessUrl } from "@codexhost/shared-contracts";

/**
 * Addresses that stay within this computer, its local network, or a private overlay: loopback,
 * RFC 1918, link-local, IPv6 ULA (including Tailscale) and IPv6 link-local. Everything else is the
 * public internet, including shared 100.64.0.0/10 unless it is confirmed to be Tailscale.
 */
const LOCAL_NETWORKS = new BlockList();
for (const [network, prefix] of [
  ["127.0.0.0", 8],
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["169.254.0.0", 16],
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

/**
 * Shared address space (RFC 6598). Tailscale hands out these addresses, but so does carrier-grade
 * NAT, where other customers share the range; only Tailscale's own report tells them apart.
 */
const SHARED_ADDRESS_SPACE = new BlockList();
SHARED_ADDRESS_SPACE.addSubnet("100.64.0.0", 10, "ipv4");

function parsedAddress(address: string): { value: string; family: "ipv4" | "ipv6" } | undefined {
  let value = address.trim().toLowerCase().split("%")[0] ?? "";
  if (value.startsWith("::ffff:") && isIP(value.slice("::ffff:".length)) === 4) {
    value = value.slice("::ffff:".length);
  }
  const family = isIP(value);
  return family === 0 ? undefined : { value, family: family === 4 ? "ipv4" : "ipv6" };
}

/** Whether an IP address belongs to a local or private network rather than the public internet. */
export function isLocalNetworkAddress(address: string): boolean {
  const parsed = parsedAddress(address);
  return parsed !== undefined && LOCAL_NETWORKS.check(parsed.value, parsed.family);
}

/** Whether an IP address is in 100.64.0.0/10, used by both Tailscale and carrier-grade NAT. */
export function isSharedAddressSpace(address: string): boolean {
  const parsed = parsedAddress(address);
  return parsed !== undefined && SHARED_ADDRESS_SPACE.check(parsed.value, parsed.family);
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

function kindOf(
  address: string,
  interfaceName: string | undefined,
  tailscaleAddresses: ReadonlySet<string>,
): keyof typeof KIND_ORDER {
  if (tailscaleAddresses.has(address)) return "tailscale";
  return interfaceName !== undefined && VIRTUAL_INTERFACE.test(interfaceName) ? "virtual" : "lan";
}

/**
 * @param host - the listening address.
 * @param port - the listening port.
 * @param interfaces - the machine's network interfaces.
 * @param tailscaleAddresses - this computer's own Tailscale addresses, as Tailscale reports them.
 * @returns Tailscale addresses, then LAN, then virtual; empty when the server listens only on this
 * computer. Public IP addresses are left out: the server refuses internet peers unless a public URL
 * is configured, and that URL is offered instead. A 100.64.0.0/10 address counts as Tailscale only
 * when Tailscale reports it; otherwise it is carrier-grade NAT and left out like a public address.
 */
export function networkAccessUrls(
  host: string,
  port: number,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
  tailscaleAddresses: ReadonlySet<string> = new Set(),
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
    .filter(
      ({ address }) =>
        isIP(address) === 0 || isLocalNetworkAddress(address) || tailscaleAddresses.has(address),
    )
    .map(({ address, name }) => ({
      kind: kindOf(address, name, tailscaleAddresses),
      url: `http://${address}:${String(port)}/`,
    }))
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
}

/** @returns the addresses worth printing: virtual ones only when nothing else is available. */
export function reachableNetworkUrls(urls: WebNetworkAccessUrl[]): WebNetworkAccessUrl[] {
  const reachable = urls.filter((entry) => entry.kind !== "virtual");
  return reachable.length > 0 ? reachable : urls;
}
