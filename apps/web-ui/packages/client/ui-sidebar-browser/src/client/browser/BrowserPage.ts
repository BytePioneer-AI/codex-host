/** Composition of one navigation provider and its presentation. */
import type { BrowserElementAnnotation } from "@codexhost/shared-contracts/browser-annotation";
import type { BrowserPresentation } from "../view/BrowserPresentation.ts";
import type { BrowserFrame } from "./BrowserFrame.ts";
import type { BrowserTabState } from "./BrowserPersistence.ts";

/** Provider construction inputs; persistence does not enter the live navigation interface. */
export interface BrowserPageOptions {
  /** Sidebar tab identity, stable across reloads of the layout. */
  readonly tabId: string;
  readonly initial: BrowserTabState | undefined;
  readonly persist: (state: BrowserTabState) => void;
  readonly openRequested: (url: string) => void;
  /** Invoked when the user picks a DOM element while element-picking mode is active. */
  readonly onElementAnnotated?: (annotation: BrowserElementAnnotation) => void;
  /** Explicit server-side tab key for collaborative tabs. */
  readonly remoteTabKey?: string;
  /** True when this tab must always stream via RemoteFrame. */
  readonly collabTab?: boolean;
  /** True when the server-side collaborative page was created by an Agent. */
  readonly createdByAgent?: boolean;
  /** True when attaching to an already-open server collaborative page without sending initial navigate. */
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
