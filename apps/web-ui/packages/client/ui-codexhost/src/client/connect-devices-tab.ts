/** Shared active-tab state for Connect Devices / Remote Peers settings without pulling UI modules. */

export type ConnectDevicesTab = "share" | "peers";

let activeConnectDevicesTab: ConnectDevicesTab = "share";
const connectDevicesTabListeners = new Set<() => void>();

export function setConnectDevicesTab(tab: ConnectDevicesTab): void {
  if (activeConnectDevicesTab === tab) return;
  activeConnectDevicesTab = tab;
  for (const listener of connectDevicesTabListeners) listener();
}

export function subscribeConnectDevicesTab(listener: () => void): () => void {
  connectDevicesTabListeners.add(listener);
  return () => {
    connectDevicesTabListeners.delete(listener);
  };
}

export function getConnectDevicesTab(): ConnectDevicesTab {
  return activeConnectDevicesTab;
}
