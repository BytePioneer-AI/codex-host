import { describe, expect, it } from "vitest";
import {
  convertAudioBlobToPcm16Wav,
  encodePcm16Wav,
  isWavMimeType,
} from "../src/client/voice-wav.ts";

function ascii(view: DataView, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(view.getUint8(offset + i));
  }
  return out;
}

describe("voice-wav", () => {
  it("writes a standard 44-byte RIFF/WAVE 16kHz mono PCM16 header and clamps samples", () => {
    const samples = new Float32Array([-1.5, -1, -0.5, 0, 0.5, 1, 1.5, Number.NaN]);
    const buffer = encodePcm16Wav(samples, 16000);
    const view = new DataView(buffer);

    expect(buffer.byteLength).toBe(44 + samples.length * 2);
    expect(ascii(view, 0, 4)).toBe("RIFF");
    expect(view.getUint32(4, true)).toBe(36 + samples.length * 2);
    expect(ascii(view, 8, 4)).toBe("WAVE");
    expect(ascii(view, 12, 4)).toBe("fmt ");
    expect(view.getUint32(16, true)).toBe(16);
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(16000); // sample rate
    expect(view.getUint32(28, true)).toBe(32000); // byte rate
    expect(view.getUint16(32, true)).toBe(2); // block align
    expect(view.getUint16(34, true)).toBe(16); // bits per sample
    expect(ascii(view, 36, 4)).toBe("data");
    expect(view.getUint32(40, true)).toBe(samples.length * 2);

    const encoded = Array.from({ length: samples.length }, (_, i) =>
      view.getInt16(44 + i * 2, true),
    );
    expect(encoded).toEqual([-32768, -32768, -16384, 0, 16384, 32767, 32767, 0]);
  });

  it("recognizes WAV MIME types", () => {
    expect(isWavMimeType("audio/wav")).toBe(true);
    expect(isWavMimeType("audio/wav; codecs=1")).toBe(true);
    expect(isWavMimeType("audio/x-wav")).toBe(true);
    expect(isWavMimeType("audio/webm;codecs=opus")).toBe(false);
    expect(isWavMimeType("audio/mp4")).toBe(false);
  });

  it("falls back safely to the original Blob when Web Audio is unavailable", async () => {
    const raw = new Blob(["webm-bytes"], { type: "audio/webm;codecs=opus" });
    const converted = await convertAudioBlobToPcm16Wav(raw, 16000);
    expect(converted).toBe(raw);
  });
});
