/** A single ephemeral preview; requesting it never modifies a draft or calls a Harness. */
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import {
  isDesktopScreenshotError,
  type DesktopScreenshotDisplay,
  type DesktopScreenshotErrorCode,
} from "@codexhost/shared-contracts/desktop-screenshot";

/** Transfer progress; present only after the Host finished capturing. */
export interface DesktopScreenshotProgress {
  readonly loaded: number;
  /** Absent when the response carries no usable length. */
  readonly total: number | undefined;
}

export interface DesktopScreenshotImage {
  readonly url: string;
  readonly capturedAt: string;
  readonly display?: DesktopScreenshotDisplay;
}

export interface DesktopScreenshotState {
  readonly sessionId: string | undefined;
  readonly pending: boolean;
  /** `Date.now()` when the current attempt began; undefined while idle. */
  readonly startedAt: number | undefined;
  /** Undefined while the Host is still capturing; defined while the image downloads. */
  readonly progress: DesktopScreenshotProgress | undefined;
  readonly image: DesktopScreenshotImage | undefined;
  /** Displays awaiting user selection when more than one display is connected. */
  readonly displays: readonly DesktopScreenshotDisplay[] | undefined;
  /** Last targeted display in this session, reused for bubble retry. */
  readonly lastDisplay: DesktopScreenshotDisplay | undefined;
  readonly error: DesktopScreenshotErrorCode | undefined;
}

const EMPTY: DesktopScreenshotState = {
  sessionId: undefined,
  pending: false,
  startedAt: undefined,
  progress: undefined,
  image: undefined,
  displays: undefined,
  lastDisplay: undefined,
  error: undefined,
};

/** Earliest a press restarts a running attempt. */
const RESTART_AFTER_MS = 3000;

export class DesktopScreenshot {
  private readonly store = createSnapshotStore<DesktopScreenshotState>(EMPTY);
  private request: AbortController | undefined;

  constructor(
    private readonly capture: (
      signal: AbortSignal,
      onProgress: (progress: DesktopScreenshotProgress) => void,
      displayId?: string,
    ) => Promise<{ image: Blob; capturedAt: string }>,
    private readonly listDisplays?: (
      signal: AbortSignal,
    ) => Promise<readonly DesktopScreenshotDisplay[]>,
  ) {}

  getSnapshot = (): DesktopScreenshotState => this.store.getSnapshot();
  subscribe = (listener: () => void): (() => void) => this.store.subscribe(listener);

  private beginAttempt(sessionId: string): AbortController | undefined {
    // A press during a running attempt restarts it, so repeated taps on a
    // stalled link start fresh requests instead of being swallowed. Presses
    // within the first moments are double-taps and keep the attempt.
    const running = this.request;
    if (running !== undefined) {
      const startedAt = this.getSnapshot().startedAt ?? 0;
      if (Date.now() - startedAt < RESTART_AFTER_MS) return undefined;
      this.request = undefined;
      running.abort();
    }
    if (this.getSnapshot().sessionId !== sessionId) this.close();
    const request = new AbortController();
    this.request = request;
    return request;
  }

  /**
   * Entry point for the composer button: when multiple displays exist, open
   * the picker; when only one display exists, capture immediately.
   */
  requestCapture = async (sessionId: string): Promise<void> => {
    if (this.listDisplays === undefined) {
      await this.refresh(sessionId);
      return;
    }
    const request = this.beginAttempt(sessionId);
    if (request === undefined) return;
    this.store.set({
      ...this.getSnapshot(),
      sessionId,
      pending: true,
      startedAt: Date.now(),
      progress: undefined,
      displays: undefined,
      error: undefined,
    });
    try {
      const displays = await this.listDisplays(request.signal);
      if (this.request !== request || request.signal.aborted) return;
      if (displays.length === 0) {
        this.store.set({
          ...this.getSnapshot(),
          pending: false,
          startedAt: undefined,
          progress: undefined,
          displays: undefined,
          error: "display-unavailable",
        });
        return;
      }
      if (displays.length > 1) {
        this.request = undefined;
        this.store.set({
          ...this.getSnapshot(),
          pending: false,
          startedAt: undefined,
          progress: undefined,
          displays,
          error: undefined,
        });
        return;
      }
      const [only] = displays;
      await this.captureWithRequest(
        request,
        sessionId,
        only,
        only?.isPrimary ? undefined : only?.id,
      );
    } catch (error) {
      if (this.request !== request || request.signal.aborted) return;
      const code = error instanceof Error ? error.message : error;
      this.store.set({
        ...this.getSnapshot(),
        pending: false,
        startedAt: undefined,
        progress: undefined,
        displays: undefined,
        error: isDesktopScreenshotError(code) ? code : "unavailable",
      });
    } finally {
      if (this.request === request) this.request = undefined;
    }
  };

  pickDisplay = (sessionId: string, display: DesktopScreenshotDisplay): Promise<void> =>
    this.refresh(sessionId, display);

  dismissDisplayPicker = (): void => {
    if (this.getSnapshot().displays === undefined) return;
    this.store.set({ ...this.getSnapshot(), displays: undefined });
  };

  refresh = async (sessionId: string, display?: DesktopScreenshotDisplay): Promise<void> => {
    // No display chosen yet (for example the display list failed): list again so the picker can show.
    const snapshot = this.getSnapshot();
    const chosen = snapshot.sessionId === sessionId ? snapshot.lastDisplay : undefined;
    if (display === undefined && chosen === undefined && this.listDisplays !== undefined) {
      await this.requestCapture(sessionId);
      return;
    }
    const request = this.beginAttempt(sessionId);
    if (request === undefined) return;
    const target = display ?? this.getSnapshot().lastDisplay;
    this.store.set({
      ...this.getSnapshot(),
      sessionId,
      pending: true,
      startedAt: Date.now(),
      progress: undefined,
      displays: undefined,
      lastDisplay: target,
      error: undefined,
    });
    try {
      await this.captureWithRequest(request, sessionId, target, target?.id);
    } catch (error) {
      if (this.request !== request || request.signal.aborted) return;
      const code = error instanceof Error ? error.message : error;
      this.store.set({
        ...this.getSnapshot(),
        pending: false,
        startedAt: undefined,
        progress: undefined,
        error: isDesktopScreenshotError(code) ? code : "unavailable",
      });
    } finally {
      if (this.request === request) this.request = undefined;
    }
  };

  private async captureWithRequest(
    request: AbortController,
    sessionId: string,
    display: DesktopScreenshotDisplay | undefined,
    displayId: string | undefined,
  ): Promise<void> {
    const result = await this.capture(
      request.signal,
      (progress) => {
        if (this.request === request) this.store.set({ ...this.getSnapshot(), progress });
      },
      displayId,
    );
    if (this.request !== request || request.signal.aborted) return;
    const old = this.getSnapshot().image;
    const image: DesktopScreenshotImage = {
      url: URL.createObjectURL(result.image),
      capturedAt: result.capturedAt,
      ...(display === undefined ? {} : { display }),
    };
    this.store.set({
      sessionId,
      pending: false,
      startedAt: undefined,
      progress: undefined,
      image,
      displays: undefined,
      lastDisplay: display,
      error: undefined,
    });
    if (old !== undefined) URL.revokeObjectURL(old.url);
  }

  /** Abandon the in-flight request, keeping any earlier image. */
  cancel = (): void => {
    const request = this.request;
    if (request === undefined) return;
    this.request = undefined;
    request.abort();
    this.store.set({
      ...this.getSnapshot(),
      pending: false,
      startedAt: undefined,
      progress: undefined,
    });
  };

  close = (sessionId?: string): void => {
    if (sessionId !== undefined && this.getSnapshot().sessionId !== sessionId) return;
    const request = this.request;
    this.request = undefined;
    request?.abort();
    const old = this.getSnapshot().image;
    this.store.set(EMPTY);
    if (old !== undefined) URL.revokeObjectURL(old.url);
  };
}
