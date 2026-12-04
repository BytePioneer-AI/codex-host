/** Zero-dependency browser Web Audio encoder for 16kHz mono 16-bit PCM WAV. */

const WAV_HEADER_BYTES = 44;
const PCM_FORMAT_TAG = 1;
const MONO_CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
const BYTES_PER_SAMPLE = BITS_PER_SAMPLE / 8;

interface AudioContextConstructors {
  AudioContext?: typeof AudioContext;
  webkitAudioContext?: typeof AudioContext;
  OfflineAudioContext?: typeof OfflineAudioContext;
  webkitOfflineAudioContext?: typeof OfflineAudioContext;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

export function isWavMimeType(mimeType: string): boolean {
  return /^audio\/(?:wav|wave|x-wav)(?:\s*;|$)/i.test(mimeType.trim());
}

/**
 * Encode mono Float32 samples in [-1, 1] into a standard 44-byte RIFF/WAVE PCM16 buffer.
 */
export function encodePcm16Wav(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const safeRate = Math.max(1, Math.round(sampleRate));
  const dataBytes = samples.length * BYTES_PER_SAMPLE;
  const buffer = new ArrayBuffer(WAV_HEADER_BYTES + dataBytes);
  const view = new DataView(buffer);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, PCM_FORMAT_TAG, true);
  view.setUint16(22, MONO_CHANNELS, true);
  view.setUint32(24, safeRate, true);
  view.setUint32(28, safeRate * MONO_CHANNELS * BYTES_PER_SAMPLE, true);
  view.setUint16(32, MONO_CHANNELS * BYTES_PER_SAMPLE, true);
  view.setUint16(34, BITS_PER_SAMPLE, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, dataBytes, true);

  let offset = WAV_HEADER_BYTES;
  for (let i = 0; i < samples.length; i += 1) {
    const raw = samples[i] ?? 0;
    const clamped = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
    const int16 =
      clamped < 0
        ? Math.max(-0x8000, Math.round(clamped * 0x8000))
        : Math.min(0x7fff, Math.round(clamped * 0x7fff));
    view.setInt16(offset, int16, true);
    offset += BYTES_PER_SAMPLE;
  }

  return buffer;
}

/**
 * Decode a browser-recorded audio Blob and resample to 16kHz mono 16-bit PCM WAV.
 * Falls back safely to the original Blob if Web Audio is unavailable or decoding fails.
 */
export async function convertAudioBlobToPcm16Wav(
  blob: Blob,
  targetSampleRate = 16000,
): Promise<Blob> {
  if (blob.size === 0) return blob;
  const ctors = globalThis as unknown as AudioContextConstructors;
  const AudioCtx = ctors.AudioContext ?? ctors.webkitAudioContext;
  const OfflineCtx = ctors.OfflineAudioContext ?? ctors.webkitOfflineAudioContext;
  if (!AudioCtx || !OfflineCtx) return blob;

  let decodeContext: AudioContext | undefined;
  try {
    const rawBuffer = await blob.arrayBuffer();
    decodeContext = new AudioCtx();
    const decoded = await decodeContext.decodeAudioData(rawBuffer.slice(0));
    const targetFrames = Math.max(1, Math.ceil(decoded.duration * targetSampleRate));
    const offline = new OfflineCtx(MONO_CHANNELS, targetFrames, targetSampleRate);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start(0);
    const rendered = await offline.startRendering();
    const samples = rendered.getChannelData(0);
    return new Blob([encodePcm16Wav(samples, targetSampleRate)], { type: "audio/wav" });
  } catch {
    return blob;
  } finally {
    if (decodeContext) {
      void decodeContext.close().catch(() => {});
    }
  }
}
