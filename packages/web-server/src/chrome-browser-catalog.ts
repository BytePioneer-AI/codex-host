interface ChromeBrowser {
  readonly id: string;
  readonly displayName: string;
  readonly darwin?: { readonly relativeAppSupportDir: readonly string[] };
  readonly linux?: { readonly relativeConfigDir: readonly string[] };
  readonly win32?: {
    readonly relativeLocalAppDataDir: readonly string[];
    readonly registryVendorPath: string;
  };
}

export const chromeBrowserCatalog: readonly ChromeBrowser[] = [
  {
    id: "arc",
    displayName: "Arc",
    darwin: { relativeAppSupportDir: ["Arc", "User Data"] },
  },
  {
    id: "brave",
    displayName: "Brave",
    darwin: { relativeAppSupportDir: ["BraveSoftware", "Brave-Browser"] },
    linux: { relativeConfigDir: ["BraveSoftware", "Brave-Browser"] },
    win32: {
      relativeLocalAppDataDir: ["BraveSoftware", "Brave-Browser", "User Data"],
      registryVendorPath: "BraveSoftware\\Brave-Browser",
    },
  },
  {
    id: "chrome",
    displayName: "Google Chrome",
    darwin: { relativeAppSupportDir: ["Google", "Chrome"] },
    linux: { relativeConfigDir: ["google-chrome"] },
    win32: {
      relativeLocalAppDataDir: ["Google", "Chrome", "User Data"],
      registryVendorPath: "Google\\Chrome",
    },
  },
  {
    id: "chrome-beta",
    displayName: "Google Chrome Beta",
    darwin: { relativeAppSupportDir: ["Google", "Chrome Beta"] },
    linux: { relativeConfigDir: ["google-chrome-beta"] },
  },
  {
    id: "chrome-canary",
    displayName: "Google Chrome Canary",
    darwin: { relativeAppSupportDir: ["Google", "Chrome Canary"] },
  },
  { id: "chrome-dev", displayName: "Google Chrome Dev" },
  {
    id: "chromium",
    displayName: "Chromium",
    darwin: { relativeAppSupportDir: ["Chromium"] },
    linux: { relativeConfigDir: ["chromium"] },
    win32: {
      relativeLocalAppDataDir: ["Chromium", "User Data"],
      registryVendorPath: "Chromium",
    },
  },
  {
    id: "dia",
    displayName: "Dia",
    darwin: { relativeAppSupportDir: ["Dia", "User Data"] },
  },
  {
    id: "edge",
    displayName: "Microsoft Edge",
    darwin: { relativeAppSupportDir: ["Microsoft Edge"] },
    linux: { relativeConfigDir: ["microsoft-edge"] },
    win32: {
      relativeLocalAppDataDir: ["Microsoft", "Edge", "User Data"],
      registryVendorPath: "Microsoft\\Edge",
    },
  },
  { id: "ego-lite", displayName: "Ego Lite" },
  { id: "opera", displayName: "Opera" },
  {
    id: "vivaldi",
    displayName: "Vivaldi",
    darwin: { relativeAppSupportDir: ["Vivaldi"] },
    linux: { relativeConfigDir: ["vivaldi"] },
    win32: {
      relativeLocalAppDataDir: ["Vivaldi", "User Data"],
      registryVendorPath: "Vivaldi",
    },
  },
];

export function resolveBrowserDisplayName(browserId: string): string {
  return chromeBrowserCatalog.find(({ id }) => id === browserId)?.displayName ?? "Chrome";
}
