import fs from "node:fs";
import path from "node:path";

import {
  DEFAULT_ZOOM_PERCENT,
  SHELL_ZOOM_FILE,
  ZOOM_LADDER,
  type ZoomStatePayload,
} from "../../shared/contracts.js";
import { writeJsonAtomicSync } from "./fs-atomic.js";

const ZOOM_SET = new Set<number>(ZOOM_LADDER);

export function percentToZoomFactor(percent: number): number {
  return percent / 100;
}

export function snapZoomPercent(percent: number): number {
  if (!Number.isFinite(percent)) {
    return DEFAULT_ZOOM_PERCENT;
  }
  const rounded = Math.round(percent);
  const min = ZOOM_LADDER[0];
  const max = ZOOM_LADDER[ZOOM_LADDER.length - 1];
  if (rounded < min || rounded > max) {
    return DEFAULT_ZOOM_PERCENT;
  }
  let best: number = DEFAULT_ZOOM_PERCENT;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of ZOOM_LADDER) {
    const distance = Math.abs(candidate - rounded);
    if (
      distance < bestDistance ||
      (distance === bestDistance && candidate === DEFAULT_ZOOM_PERCENT)
    ) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

export function persistZoomPercent(dataDir: string, percent: number): string {
  const filePath = path.join(dataDir, SHELL_ZOOM_FILE);
  writeJsonAtomicSync(filePath, { percent }, 0o600);
  return filePath;
}

export class ZoomController {
  private percent: number;
  private revision = 0;
  private lastPersisted: number | null;

  private constructor(percent: number, persisted: number | null) {
    this.percent = percent;
    this.lastPersisted = persisted;
  }

  static load(dataDir: string): ZoomController {
    const filePath = path.join(dataDir, SHELL_ZOOM_FILE);
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as { percent?: unknown };
      if (typeof raw?.percent === "number") {
        const snapped = snapZoomPercent(raw.percent);
        return new ZoomController(snapped, snapped);
      }
    } catch {
      // ignore missing or corrupt file
    }
    return new ZoomController(DEFAULT_ZOOM_PERCENT, DEFAULT_ZOOM_PERCENT);
  }

  getState(): ZoomStatePayload {
    return {
      percent: this.percent,
      ladder: ZOOM_LADDER,
      revision: this.revision,
    };
  }

  getPercent(): number {
    return this.percent;
  }

  getFactor(): number {
    return percentToZoomFactor(this.percent);
  }

  resolveStep(delta: number): number {
    const currentIdx = ZOOM_LADDER.indexOf(this.percent as (typeof ZOOM_LADDER)[number]);
    const idx = currentIdx === -1 ? ZOOM_LADDER.indexOf(DEFAULT_ZOOM_PERCENT) : currentIdx;
    if (delta === 1) {
      return ZOOM_LADDER[Math.min(ZOOM_LADDER.length - 1, idx + 1)];
    }
    if (delta === -1) {
      return ZOOM_LADDER[Math.max(0, idx - 1)];
    }
    throw new Error(`Invalid zoom step direction: ${delta}`);
  }

  resolveSet(percent: number): number {
    const rounded = Math.round(Number(percent));
    if (!ZOOM_SET.has(rounded)) {
      throw new Error(`Unsupported zoom percent: ${percent}`);
    }
    return rounded;
  }

  commit(percent: number): { state: ZoomStatePayload; changed: boolean } {
    if (percent === this.percent) {
      return { state: this.getState(), changed: false };
    }
    this.percent = percent;
    this.revision += 1;
    return { state: this.getState(), changed: true };
  }

  persistIfChanged(dataDir: string): void {
    if (this.lastPersisted === this.percent) {
      return;
    }
    try {
      persistZoomPercent(dataDir, this.percent);
      this.lastPersisted = this.percent;
    } catch (error) {
      console.error("CodexHost: could not save desktop shell zoom:", error);
    }
  }
}
