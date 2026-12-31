/** Composition of one navigation provider and its presentation. */
import type { BrowserElementAnnotation } from "@codexhost/shared-contracts/browser-annotation";
import type { BrowserPresentation } from "../view/BrowserPresentation.ts";
import type { BrowserFrame } from "./BrowserFrame.ts";
import type { BrowserTabState } from "./BrowserPersistence.ts";

/** Request from a frame to open another sidebar browser tab (by URL or by attaching to an adopted server tab). */
export interface BrowserOpenTabRequest {
  readonly url?: string;
  readonly tabKey?: string;
  readonly collabTab?: boolean;
  readonly attachOnly?: boolean;
  readonly createdByAgent?: boolean;
}

/** Provider construction inputs; persistence does not enter the live navigation interface. */
export interface BrowserPageOptions {
  /** Sidebar tab identity, stable across reloads of the layout. */
  readonly tabId: string;
  readonly initial: BrowserTabState | undefined;
  readonly persist: (state: BrowserTabState) => void;
  readonly openRequested: (request: string | BrowserOpenTabRequest) => void;
  /** Called when the backing page closes itself (for example via `window.close()`). */
  readonly closeRequested?: () => void;
  /** Invoked when the user picks a DOM element while element-picking mode is active. */
  readonly onElementAnnotated?: (annotation: BrowserElementAnnotation) => void;
  /** Explicit server-side tab key for collaborative or adopted popup tabs. */
  readonly remoteTabKey?: string;
  /** True when this tab must always stream via RemoteFrame. */
  readonly collabTab?: boolean;
  /** True when the server-side collaborative page was created by an Agent. */
  readonly createdByAgent?: boolean;
  /** True when attaching to an already-open server page without sending initial navigate. */
  readonly attachOnly?: boolean;
  /** Optional display URL synced from server summary while waiting for the first WebSocket state frame. */
  readonly initialDisplayUrl?: string;
}

/** The owning controller disposes frame; UI mounts only presentation. */
export interface BrowserPage {
  readonly frame: BrowserFrame;
  readonly presentation: BrowserPresentation;
}

/** Construct an idle provider without attaching DOM; saved navigation waits for an explicit frame command. */
export type BrowserPageFactory = (options: BrowserPageOptions) => BrowserPage;
