/** Load Connect Devices, Remote Peers, Sync Mesh, and QR (`uqr`) only when the section opens. */
import { lazy, Suspense, type ComponentProps, type ReactNode } from "react";
import type { ConnectDevicesSection } from "./ConnectDevicesSection.tsx";

const LoadedConnectDevicesSection = lazy(async () => ({
  default: (await import("./ConnectDevicesSection.tsx")).ConnectDevicesSection,
}));

export type LazyConnectDevicesSectionProps = ComponentProps<typeof ConnectDevicesSection>;

/**
 * Suspend while the lazy Connect Devices / Remote Peers chunk arrives.
 * Keeps Remote Peers, Sync Mesh topology, pairing modals, and `uqr` off first paint.
 */
export function LazyConnectDevicesSection(props: LazyConnectDevicesSectionProps): ReactNode {
  return (
    <Suspense fallback={null}>
      <LoadedConnectDevicesSection {...props} />
    </Suspense>
  );
}
