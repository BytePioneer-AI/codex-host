/**
 * Cross-platform media audio playback and built-in tone synthesis for desktop
 * shell notifications.
 *
 * Playing through the OS media audio path (rather than the OS alert sound
 * channel) gives users independent volume control, custom audio files, and
 * consistent delivery under virtual audio routing or local hardware mute.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  BUILTIN_NOTIFICATION_SOUNDS,
  DEFAULT_NOTIFICATION_SOUND,
  DEFAULT_NOTIFICATION_SOUND_VOLUME,
  NOTIFICATION_SOUND_PRESETS,
  type BuiltinNotificationSound,
  type NotificationSoundConfig,
  type NotificationSoundPreset,
} from "../../shared/contracts.js";

const SAMPLE_RATE = 44_100;
const SOUND_CACHE_DIR = path.join("cache", "notification-sounds");
const SOUND_CACHE_VERSION = "v1";
const MAX_CUSTOM_SOUND_PATH_CHARS = 4096;
const MAX_CUSTOM_SOUND_BYTES = 16 * 1024 * 1024;
const MAX_PLAYBACK_MS = 10_000;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

const PRESET_SET = new Set<string>(NOTIFICATION_SOUND_PRESETS);
const BUILTIN_SET = new Set<string>(BUILTIN_NOTIFICATION_SOUNDS);

const DARWIN_EXTENSIONS = ["wav", "mp3", "m4a", "aac", "aiff", "aif", "caf", "flac"] as const;
const WIN32_EXTENSIONS = ["wav", "mp3", "m4a", "wma"] as const;
const LINUX_EXTENSIONS = ["wav", "ogg", "flac", "mp3"] as const;

const WINDOWS_MEDIA_PLAYER_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName PresentationCore",
  "$file = $env:CODEXHOST_SOUND_FILE",
  "$vol = [double]$env:CODEXHOST_SOUND_VOLUME",
  "$player = New-Object System.Windows.Media.MediaPlayer",
  "$player.Volume = [Math]::Max(0.0, [Math]::Min(1.0, $vol))",
  "$player.Open([Uri]::new($file))",
  "$deadline = [DateTime]::UtcNow.AddMilliseconds(3000)",
  "while (-not $player.NaturalDuration.HasTimeSpan -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 25 }",
  "$ms = if ($player.NaturalDuration.HasTimeSpan) { [Math]::Min([int]$player.NaturalDuration.TimeSpan.TotalMilliseconds + 150, 9500) } else { 1500 }",
  "$player.Play()",
  "Start-Sleep -Milliseconds $ms",
  "$player.Stop()",
  "$player.Close()",
].join("; ");

export function allowedCustomSoundExtensions(platform: NodeJS.Platform): readonly string[] {
  if (platform === "darwin") return DARWIN_EXTENSIONS;
  if (platform === "win32") return WIN32_EXTENSIONS;
  if (platform === "linux") return LINUX_EXTENSIONS;
  return [];
}

export function isBuiltinNotificationSound(value: string): value is BuiltinNotificationSound {
  return BUILTIN_SET.has(value);
}

export function isMediaNotificationSound(sound: NotificationSoundPreset): boolean {
  return sound !== "system" && sound !== "none";
}

export function parseNotificationSoundPreset(raw: unknown): NotificationSoundPreset {
  if (typeof raw === "string" && PRESET_SET.has(raw)) {
    return raw as NotificationSoundPreset;
  }
  return DEFAULT_NOTIFICATION_SOUND;
}

export function normalizeNotificationSoundVolume(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_NOTIFICATION_SOUND_VOLUME;
  }
  return Math.max(0, Math.min(100, Math.round(raw)));
}

export function sanitizeCustomSoundPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_CUSTOM_SOUND_PATH_CHARS ||
    CONTROL_CHAR_PATTERN.test(trimmed) ||
    !path.isAbsolute(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

/** Validates that a custom sound path is a readable, bounded audio file for this platform. */
export function validateCustomSoundFile(
  filePath: unknown,
  platform: NodeJS.Platform,
): string | null {
  const sanitized = sanitizeCustomSoundPath(filePath);
  if (sanitized === null) return null;
  const ext = path.extname(sanitized).replace(/^\./, "").toLowerCase();
  const allowed = allowedCustomSoundExtensions(platform);
  if (allowed.length > 0 && !allowed.includes(ext)) return null;
  try {
    const stat = statSync(sanitized);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_CUSTOM_SOUND_BYTES) return null;
    return sanitized;
  } catch {
    return null;
  }
}

interface ToneNote {
  readonly startSec: number;
  readonly durationSec: number;
  readonly startFreq: number;
  readonly endFreq?: number;
  readonly decayRate: number;
  readonly gain: number;
  readonly harmonics?: readonly { readonly ratio: number; readonly gain: number }[];
}

const BUILTIN_TONE_SPECS: Readonly<
  Record<
    BuiltinNotificationSound,
    { readonly durationSec: number; readonly notes: readonly ToneNote[] }
  >
> = {
  chime: {
    durationSec: 0.44,
    notes: [
      {
        startSec: 0,
        durationSec: 0.24,
        startFreq: 1046.5,
        decayRate: 11,
        gain: 0.82,
        harmonics: [{ ratio: 2, gain: 0.16 }],
      },
      {
        startSec: 0.11,
        durationSec: 0.33,
        startFreq: 1567.98,
        decayRate: 8.5,
        gain: 0.9,
        harmonics: [{ ratio: 2, gain: 0.14 }],
      },
    ],
  },
  bell: {
    durationSec: 0.54,
    notes: [
      {
        startSec: 0,
        durationSec: 0.54,
        startFreq: 880,
        decayRate: 6.2,
        gain: 0.85,
        harmonics: [
          { ratio: 1.003, gain: 0.14 },
          { ratio: 2, gain: 0.2 },
          { ratio: 3, gain: 0.07 },
        ],
      },
    ],
  },
  ping: {
    durationSec: 0.32,
    notes: [
      {
        startSec: 0,
        durationSec: 0.32,
        startFreq: 1318.51,
        decayRate: 11.5,
        gain: 0.95,
        harmonics: [{ ratio: 2, gain: 0.14 }],
      },
    ],
  },
  pop: {
    durationSec: 0.2,
    notes: [
      {
        startSec: 0,
        durationSec: 0.19,
        startFreq: 420,
        endFreq: 900,
        decayRate: 18,
        gain: 0.95,
        harmonics: [{ ratio: 2, gain: 0.1 }],
      },
    ],
  },
  drop: {
    durationSec: 0.34,
    notes: [
      {
        startSec: 0,
        durationSec: 0.16,
        startFreq: 783.99,
        decayRate: 18,
        gain: 0.82,
        harmonics: [{ ratio: 2, gain: 0.12 }],
      },
      {
        startSec: 0.09,
        durationSec: 0.25,
        startFreq: 1174.66,
        decayRate: 12,
        gain: 0.88,
        harmonics: [{ ratio: 2, gain: 0.1 }],
      },
    ],
  },
};

function encodePcm16MonoWav(samples: Float64Array): Buffer {
  const dataBytes = samples.length * 2;
  const buffer = Buffer.allocUnsafe(44 + dataBytes);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(SAMPLE_RATE, 24);
  buffer.writeUInt32LE(SAMPLE_RATE * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataBytes, 40);

  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const abs = Math.abs(samples[i]!);
    if (abs > peak) peak = abs;
  }
  const scale = peak > 0 ? (0.72 * 32_767) / peak : 0;
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-32_767, Math.min(32_767, Math.round(samples[i]! * scale)));
    buffer.writeInt16LE(clamped, 44 + i * 2);
  }
  return buffer;
}

/** Synthesizes a clean PCM16 mono WAV buffer for a built-in notification sound preset. */
export function synthesizeBuiltinSoundWav(preset: BuiltinNotificationSound): Buffer {
  const spec = BUILTIN_TONE_SPECS[preset];
  const totalSamples = Math.max(1, Math.round(spec.durationSec * SAMPLE_RATE));
  const samples = new Float64Array(totalSamples);
  const attackSec = 0.005;
  const tailFadeSec = 0.015;

  for (const note of spec.notes) {
    const startIdx = Math.max(0, Math.round(note.startSec * SAMPLE_RATE));
    const endIdx = Math.min(
      totalSamples,
      Math.round((note.startSec + note.durationSec) * SAMPLE_RATE),
    );
    const freqEnd = note.endFreq ?? note.startFreq;
    let phase = 0;
    for (let i = startIdx; i < endIdx; i += 1) {
      const localSec = (i - startIdx) / SAMPLE_RATE;
      const progress = Math.min(1, localSec / Math.max(0.001, note.durationSec));
      const freq =
        note.endFreq === undefined
          ? note.startFreq
          : note.startFreq * Math.pow(freqEnd / note.startFreq, Math.min(1, progress * 2));
      phase += (2 * Math.PI * freq) / SAMPLE_RATE;

      const attack =
        localSec < attackSec ? 0.5 - 0.5 * Math.cos((Math.PI * localSec) / attackSec) : 1;
      const decay = Math.exp(-note.decayRate * localSec);
      const remaining = note.durationSec - localSec;
      const tail = remaining < tailFadeSec ? Math.max(0, remaining / tailFadeSec) : 1;
      const envelope = attack * decay * tail;

      let wave = Math.sin(phase);
      if (note.harmonics) {
        for (const partial of note.harmonics) {
          wave += partial.gain * Math.sin(phase * partial.ratio);
        }
      }
      samples[i] = samples[i]! + note.gain * envelope * wave;
    }
  }

  return encodePcm16MonoWav(samples);
}

/** Ensures the built-in preset WAV exists in `<dataDir>/cache/notification-sounds/` and returns its path. */
export function ensureBuiltinSoundFile(dataDir: string, preset: BuiltinNotificationSound): string {
  const dir = path.join(dataDir, SOUND_CACHE_DIR);
  const target = path.join(dir, `${SOUND_CACHE_VERSION}-${preset}.wav`);
  const expectedBytes =
    44 + Math.max(1, Math.round(BUILTIN_TONE_SPECS[preset].durationSec * SAMPLE_RATE)) * 2;
  try {
    if (existsSync(target) && statSync(target).size === expectedBytes) {
      return target;
    }
  } catch {
    // Regenerate cache file below.
  }
  mkdirSync(dir, { recursive: true });
  const wav = synthesizeBuiltinSoundWav(preset);
  const temp = path.join(dir, `.${preset}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, wav, { mode: 0o600 });
    renameSync(temp, target);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {}
    throw error;
  }
  return target;
}

export interface SoundPlaybackCommand {
  readonly file: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

export function buildSoundPlaybackCommands(
  platform: NodeJS.Platform,
  filePath: string,
  volumePercent: number,
): readonly SoundPlaybackCommand[] {
  const normalized = normalizeNotificationSoundVolume(volumePercent);
  const linearGain = normalized / 100;
  if (platform === "darwin") {
    return [
      {
        file: "/usr/bin/afplay",
        args: ["-v", linearGain.toFixed(3), filePath],
      },
    ];
  }
  if (platform === "win32") {
    return [
      {
        file: "powershell.exe",
        args: [
          "-NoProfile",
          "-NonInteractive",
          "-WindowStyle",
          "Hidden",
          "-Command",
          WINDOWS_MEDIA_PLAYER_SCRIPT,
        ],
        env: {
          ...process.env,
          CODEXHOST_SOUND_FILE: filePath,
          CODEXHOST_SOUND_VOLUME: linearGain.toFixed(3),
        },
      },
    ];
  }
  if (platform === "linux") {
    const pulseVolume = String(Math.round(linearGain * 65_536));
    return [
      { file: "paplay", args: [`--volume=${pulseVolume}`, filePath] },
      { file: "pw-play", args: [`--volume=${linearGain.toFixed(3)}`, filePath] },
      {
        file: "ffplay",
        args: [
          "-nodisp",
          "-autoexit",
          "-loglevel",
          "quiet",
          "-volume",
          String(normalized),
          filePath,
        ],
      },
      { file: "aplay", args: ["-q", filePath] },
    ];
  }
  return [];
}

export interface NotificationSoundPlayer {
  readonly supported: boolean;
  play(
    config: NotificationSoundConfig,
    options?: { readonly interrupt?: boolean },
  ): Promise<boolean>;
  dispose(): void;
}

export interface NotificationSoundPlayerDeps {
  platform: NodeJS.Platform;
  dataDir: string;
  spawnProcess?: (file: string, args: readonly string[], env?: NodeJS.ProcessEnv) => ChildProcess;
}

function defaultSpawnProcess(
  file: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): ChildProcess {
  return spawn(file, [...args], {
    stdio: "ignore",
    windowsHide: true,
    ...(env ? { env } : {}),
  });
}

export function createNotificationSoundPlayer(
  deps: NotificationSoundPlayerDeps,
): NotificationSoundPlayer {
  const supported =
    deps.platform === "darwin" || deps.platform === "win32" || deps.platform === "linux";
  const spawnProcess = deps.spawnProcess ?? defaultSpawnProcess;
  const activeChildren = new Set<{ child: ChildProcess; timer: ReturnType<typeof setTimeout> }>();
  let latestPreview: { child: ChildProcess; timer: ReturnType<typeof setTimeout> } | null = null;

  const stopEntry = (entry: { child: ChildProcess; timer: ReturnType<typeof setTimeout> }) => {
    clearTimeout(entry.timer);
    activeChildren.delete(entry);
    if (latestPreview === entry) latestPreview = null;
    try {
      if (!entry.child.killed && entry.child.exitCode === null) {
        entry.child.kill();
      }
    } catch {
      // Ignore already-exited playback process.
    }
  };

  const runCandidate = (command: SoundPlaybackCommand, interrupt: boolean): Promise<boolean> =>
    new Promise((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };

      let child: ChildProcess;
      try {
        child = spawnProcess(command.file, command.args, command.env);
      } catch {
        finish(false);
        return;
      }

      const entry = {
        child,
        timer: setTimeout(() => {
          stopEntry(entry);
        }, MAX_PLAYBACK_MS),
      };
      entry.timer.unref?.();
      activeChildren.add(entry);
      if (interrupt) latestPreview = entry;

      child.once("spawn", () => {
        finish(true);
      });
      child.once("error", () => {
        clearTimeout(entry.timer);
        activeChildren.delete(entry);
        if (latestPreview === entry) latestPreview = null;
        finish(false);
      });
      child.once("exit", () => {
        clearTimeout(entry.timer);
        activeChildren.delete(entry);
        if (latestPreview === entry) latestPreview = null;
        finish(true);
      });
    });

  return {
    supported,

    async play(config, options = {}) {
      if (!supported) return false;
      if (!isMediaNotificationSound(config.sound)) return false;
      const volume = normalizeNotificationSoundVolume(config.soundVolume);
      if (volume <= 0) return false;

      let filePath: string | null = null;
      if (isBuiltinNotificationSound(config.sound)) {
        try {
          filePath = ensureBuiltinSoundFile(deps.dataDir, config.sound);
        } catch {
          return false;
        }
      } else if (config.sound === "custom") {
        filePath = validateCustomSoundFile(config.customSoundPath, deps.platform);
      }
      if (filePath === null) return false;

      const interrupt = options.interrupt === true;
      if (interrupt && latestPreview !== null) {
        stopEntry(latestPreview);
      }

      const candidates = buildSoundPlaybackCommands(deps.platform, filePath, volume);
      for (const candidate of candidates) {
        if (await runCandidate(candidate, interrupt)) {
          return true;
        }
      }
      return false;
    },

    dispose() {
      for (const entry of [...activeChildren]) {
        stopEntry(entry);
      }
    },
  };
}
