import type { SidebarCookieSiteSummary } from "../../../shared/contracts.js";

export type ElectronSameSite = "no_restriction" | "lax" | "strict" | "unspecified";

export interface ExtractedCookie {
  readonly site: string;
  readonly hostKey: string;
  readonly name: string;
  readonly value: string;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly sameSite: ElectronSameSite;
  readonly expirationDate?: number;
}

export interface SiteScanResult {
  readonly sites: readonly SidebarCookieSiteSummary[];
  readonly skippedGoogleCount: number;
}

export interface CookieExtractionResult {
  readonly cookies: readonly ExtractedCookie[];
  readonly skippedCookieCount: number;
}
