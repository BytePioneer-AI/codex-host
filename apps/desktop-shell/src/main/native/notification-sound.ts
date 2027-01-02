/**
 * Local sound discovery and media playback for desktop notifications.
 *
 * Playing through the OS media audio path (rather than the OS alert sound
 * channel) gives users independent volume control, custom audio files, and
 * consistent delivery under virtual audio routing or local hardware mute.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import {
  BUILTIN_NOTIFICATION_SOUNDS,
  MACOS_NOTIFICATION_SOUNDS,
  DEFAULT_NOTIFICATION_SOUND,
  DEFAULT_NOTIFICATION_SOUND_VOLUME,
  NOTIFICATION_SOUND_PRESETS,
  type BuiltinNotificationSound,
  type NotificationSoundConfig,
  type NotificationSoundPreset,
} from "../../shared/contracts.js";

const SOUND_CACHE_DIR = path.join("cache", "notification-sounds");
const MAX_CUSTOM_SOUND_PATH_CHARS = 4096;
const MAX_CUSTOM_SOUND_BYTES = 16 * 1024 * 1024;
const MAX_PLAYBACK_MS = 10_000;
const WINDOWS_MAX_PATH = 260;
export const CODEX_SOUND_DIR_RETRY_MS = 60_000;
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
  return sound !== "none";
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
    accessSync(sanitized, constants.R_OK);
    return sanitized;
  } catch {
    return null;
  }
}

/** The launcher resolves the official installation, including Store and portable builds. */
export function codexSoundDirectory(
  platform: NodeJS.Platform,
  installRoot: unknown,
): string | null {
  if (typeof installRoot !== "string" || !path.isAbsolute(installRoot)) return null;
  if (platform === "darwin") return path.join(installRoot, "Contents", "Resources");
  if (platform === "win32") {
    // Portable installs can point directly at the directory containing ChatGPT.exe.
    const app = existsSync(path.join(installRoot, "ChatGPT.exe"))
      ? installRoot
      : path.join(installRoot, "app");
    return path.join(app, "resources");
  }
  if (platform === "linux") return path.join(installRoot, "resources");
  return null;
}

/**
 * Scales a standard PCM16 RIFF/WAVE buffer in-place copy by `linearGain` (0..1)
 * so backends without a CLI volume flag (such as Linux `aplay`) still honor volume.
 * Returns `null` when the buffer is not a standard PCM16 WAVE file.
 */
export function scalePcm16WavBuffer(raw: Buffer, linearGain: number): Buffer | null {
  if (
    raw.length < 44 ||
    raw.subarray(0, 4).toString("ascii") !== "RIFF" ||
    raw.subarray(8, 12).toString("ascii") !== "WAVE"
  ) {
    return null;
  }
  const gain = Math.max(0, Math.min(1, linearGain));
  let offset = 12;
  let audioFormat = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;

  while (offset + 8 <= raw.length) {
    const chunkId = raw.subarray(offset, offset + 4).toString("ascii");
    const chunkSize = raw.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    const bodyEnd = Math.min(raw.length, bodyStart + chunkSize);
    if (chunkId === "fmt " && bodyEnd - bodyStart >= 16) {
      audioFormat = raw.readUInt16LE(bodyStart);
      bitsPerSample = raw.readUInt16LE(bodyStart + 14);
    } else if (chunkId === "data") {
      dataStart = bodyStart;
      dataSize = bodyEnd - bodyStart;
      break;
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (audioFormat !== 1 || bitsPerSample !== 16 || dataStart < 0 || dataSize < 2) {
    return null;
  }
  const scaled = Buffer.from(raw);
  const sampleBytes = dataSize - (dataSize % 2);
  for (let pos = dataStart; pos < dataStart + sampleBytes; pos += 2) {
    const sample = scaled.readInt16LE(pos);
    const next = Math.max(-32_768, Math.min(32_767, Math.round(sample * gain)));
    scaled.writeInt16LE(next, pos);
  }
  return scaled;
}

export interface SoundPlaybackCommand {
  readonly file: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  /** True when the backend lacks a CLI gain flag and needs pre-scaled PCM16 WAV input. */
  readonly requiresScaledWav?: boolean;
}

// Windows PowerShell's System.Uri rejects the launcher's \\?\ prefix. Only strip
// it when the ordinary Win32 spelling still refers to the same file.
function windowsMediaPlayerPath(filePath: string): string {
  if (!filePath.startsWith("\\\\?\\") || filePath.includes("/")) return filePath;
  const body = filePath.slice(4);
  const unc = /^UNC\\/i.test(body);
  if (!unc && !/^[A-Za-z]:\\/.test(body)) return filePath;
  const ordinary = unc ? "\\\\" + body.slice(4) : body;
  const parts = body.slice(unc ? 4 : 3).split("\\");
  if (
    ordinary.length >= WINDOWS_MAX_PATH ||
    (unc && parts.length < 3) ||
    parts.some((part) => !part || part.endsWith(".") || part.endsWith(" "))
  ) {
    return filePath;
  }
  return ordinary;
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
          CODEXHOST_SOUND_FILE: windowsMediaPlayerPath(filePath),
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
      { file: "aplay", args: ["-q", filePath], requiresScaledWav: true },
    ];
  }
  return [];
}

export interface NotificationSoundPlayer {
  readonly supported: boolean;
  readonly presets: readonly BuiltinNotificationSound[];
  builtinSounds(): Promise<readonly { sound: BuiltinNotificationSound; available: boolean }[]>;
  /** Returns the playable audio file path for `config`, or `null` when unavailable. */
  resolvePlayableFile(config: NotificationSoundConfig): Promise<string | null>;
  play(
    config: NotificationSoundConfig,
    options?: { readonly interrupt?: boolean },
  ): Promise<boolean>;
  dispose(): void;
}

export interface NotificationSoundPlayerDeps {
  platform: NodeJS.Platform;
  dataDir: string;
  getCodexSoundDirectory?: () => Promise<string | null>;
  macosSoundsDir?: string;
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

type CandidateOutcome = "played" | "failed" | "interrupted";

interface ActivePlaybackEntry {
  child: ChildProcess;
  timer: ReturnType<typeof setTimeout>;
  interrupted: boolean;
  cleanup?: (() => void) | undefined;
}

export function createNotificationSoundPlayer(
  deps: NotificationSoundPlayerDeps,
): NotificationSoundPlayer {
  const supported =
    deps.platform === "darwin" || deps.platform === "win32" || deps.platform === "linux";
  const presets: readonly BuiltinNotificationSound[] =
    deps.platform === "darwin" ? BUILTIN_NOTIFICATION_SOUNDS : ["default", "classic"];
  let codexDirectory: string | undefined;
  let codexDirectoryPending: Promise<string | null> | undefined;
  let codexDirectoryRetryAfter = 0;

  const resolveCodexDirectory = (): Promise<string | null> => {
    if (codexDirectory !== undefined) return Promise.resolve(codexDirectory);
    if (codexDirectoryPending !== undefined) return codexDirectoryPending;
    if (Date.now() < codexDirectoryRetryAfter) return Promise.resolve(null);
    if (!deps.getCodexSoundDirectory) {
      codexDirectoryRetryAfter = Number.POSITIVE_INFINITY;
      return Promise.resolve(null);
    }
    const pending = deps
      .getCodexSoundDirectory()
      .catch(() => null)
      .then((dir) => {
        if (dir) {
          codexDirectory = dir;
          return dir;
        }
        codexDirectoryRetryAfter = Date.now() + CODEX_SOUND_DIR_RETRY_MS;
        return null;
      })
      .finally(() => {
        if (codexDirectoryPending === pending) {
          codexDirectoryPending = undefined;
        }
      });
    codexDirectoryPending = pending;
    return pending;
  };
  const spawnProcess = deps.spawnProcess ?? defaultSpawnProcess;
  const activeChildren = new Set<ActivePlaybackEntry>();
  let latestPreview: ActivePlaybackEntry | null = null;
  let previewGeneration = 0;
  let disposed = false;

  const finishEntry = (entry: ActivePlaybackEntry) => {
    clearTimeout(entry.timer);
    activeChildren.delete(entry);
    if (latestPreview === entry) latestPreview = null;
    try {
      entry.cleanup?.();
    } catch {
      // Ignore temporary file cleanup errors.
    }
    entry.cleanup = undefined;
  };

  const stopEntry = (entry: ActivePlaybackEntry, markInterrupted: boolean) => {
    if (markInterrupted) entry.interrupted = true;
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
    try {
      entry.cleanup?.();
    } catch {
      // Ignore temporary file cleanup errors.
    }
    entry.cleanup = undefined;
  };

  const builtinFile = async (sound: BuiltinNotificationSound): Promise<string | null> => {
    if (sound === "default" || sound === "classic") {
      const dir = await resolveCodexDirectory();
      if (!dir) return null;
      const filename = sound === "classic" ? "codex-classic.wav" : "codex-notification.wav";
      return validateCustomSoundFile(path.join(dir, filename), deps.platform);
    }
    if (deps.platform !== "darwin" || !MACOS_NOTIFICATION_SOUNDS.includes(sound)) return null;
    const dir = deps.macosSoundsDir ?? "/System/Library/Sounds";
    return validateCustomSoundFile(path.join(dir, `${sound}.aiff`), deps.platform);
  };

  const resolvePlayableFile = async (config: NotificationSoundConfig): Promise<string | null> => {
    if (!supported) return null;
    if (isBuiltinNotificationSound(config.sound)) return builtinFile(config.sound);
    if (config.sound === "custom")
      return validateCustomSoundFile(config.customSoundPath, deps.platform);
    return null;
  };

  const prepareScaledWavIfNeeded = (
    command: SoundPlaybackCommand,
    sourceFile: string,
    volumePercent: number,
  ): { command: SoundPlaybackCommand; cleanup?: () => void } | null => {
    if (!command.requiresScaledWav || volumePercent >= 100) {
      return { command };
    }
    try {
      const scaled = scalePcm16WavBuffer(readFileSync(sourceFile), volumePercent / 100);
      if (scaled === null) return null;
      const dir = path.join(deps.dataDir, SOUND_CACHE_DIR);
      mkdirSync(dir, { recursive: true });
      const tempFile = path.join(dir, `.scaled-${process.pid}-${randomUUID()}.wav`);
      writeFileSync(tempFile, scaled, { mode: 0o600 });
      const args = command.args.map((arg) => (arg === sourceFile ? tempFile : arg));
      return {
        command: { ...command, args },
        cleanup: () => {
          try {
            unlinkSync(tempFile);
          } catch {}
        },
      };
    } catch {
      return null;
    }
  };

  const runCandidate = (
    command: SoundPlaybackCommand,
    interrupt: boolean,
    cleanup?: () => void,
  ): Promise<CandidateOutcome> =>
    new Promise((resolve) => {
      let settled = false;
      const finish = (outcome: CandidateOutcome) => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };

      let child: ChildProcess;
      try {
        child = spawnProcess(command.file, command.args, command.env);
      } catch {
        try {
          cleanup?.();
        } catch {}
        finish("failed");
        return;
      }

      const entry: ActivePlaybackEntry = {
        child,
        interrupted: false,
        cleanup,
        timer: setTimeout(() => {
          stopEntry(entry, false);
        }, MAX_PLAYBACK_MS),
      };
      entry.timer.unref?.();
      activeChildren.add(entry);
      if (interrupt) latestPreview = entry;

      child.once("error", () => {
        const wasInterrupted = entry.interrupted;
        finishEntry(entry);
        finish(wasInterrupted ? "interrupted" : "failed");
      });
      child.once("exit", (code, signal) => {
        const wasInterrupted = entry.interrupted;
        finishEntry(entry);
        if (wasInterrupted) {
          finish("interrupted");
        } else if (code === 0 && signal === null) {
          finish("played");
        } else {
          finish("failed");
        }
      });
    });

  return {
    supported,
    presets,
    builtinSounds: () =>
      Promise.all(
        presets.map(async (sound) => ({
          sound,
          available: (await builtinFile(sound)) !== null,
        })),
      ),
    resolvePlayableFile,

    async play(config, options = {}) {
      if (!supported) return false;
      if (!isMediaNotificationSound(config.sound)) return false;
      const volume = normalizeNotificationSoundVolume(config.soundVolume);
      if (volume <= 0) return false;

      const interrupt = options.interrupt === true;
      const myPreviewGen = interrupt ? ++previewGeneration : 0;
      const filePath = await resolvePlayableFile(config);
      if (interrupt && myPreviewGen !== previewGeneration) return true;
      if (filePath === null || disposed) return false;
      if (interrupt && latestPreview !== null) {
        stopEntry(latestPreview, true);
      }

      const candidates = buildSoundPlaybackCommands(deps.platform, filePath, volume);
      for (const rawCandidate of candidates) {
        if (interrupt && myPreviewGen !== previewGeneration) {
          return true;
        }
        const prepared = prepareScaledWavIfNeeded(rawCandidate, filePath, volume);
        if (prepared === null) continue;
        const outcome = await runCandidate(prepared.command, interrupt, prepared.cleanup);
        if (outcome === "played" || outcome === "interrupted") {
          return true;
        }
      }
      return false;
    },

    dispose() {
      disposed = true;
      previewGeneration += 1;
      for (const entry of [...activeChildren]) {
        stopEntry(entry, true);
      }
    },
  };
}
