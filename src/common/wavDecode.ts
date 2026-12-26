/**
 * Pure RIFF/WAVE PCM decoder shared by host WAV envelope fallback and browser
 * 60 Hz lip-sync track builder. Uses `DataView` only (no Node `Buffer` / DOM
 * dependency, safe in `src/common`).
 *
 * Supports PCM tag 1 (`16`/`24`/`32`-bit) and IEEE float tag 3 (`32`-bit), plus
 * `WAVE_FORMAT_EXTENSIBLE` (`0xFFFE`) SubFormat tag (`bodyStart + 24`), with
 * 2-byte chunk alignment and full bounds checking. Returns `null` on non-RIFF
 * input (e.g. `ID3`/MP3) or unsupported `(format, bits)` combinations and never
 * throws.
 */
export interface DecodedWavMono {
  readonly samples: Float32Array;
  readonly sampleRate: number;
  readonly channels: number;
}

function readAsciiTag(view: DataView, offset: number): number {
  return (
    view.getUint8(offset) * 0x1000000 +
    view.getUint8(offset + 1) * 0x10000 +
    view.getUint8(offset + 2) * 0x100 +
    view.getUint8(offset + 3)
  );
}

const TAG_RIFF = 0x52494646; // 'RIFF'
const TAG_WAVE = 0x57415645; // 'WAVE'
const TAG_FMT = 0x666d7420; // 'fmt '
const TAG_DATA = 0x64617461; // 'data'

export function decodeWavToMonoSamples(bytes: Uint8Array): DecodedWavMono | null {
  try {
    const len = bytes.byteLength;
    if (len < 12) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (readAsciiTag(view, 0) !== TAG_RIFF || readAsciiTag(view, 8) !== TAG_WAVE) {
      return null;
    }

    let fmtFound = false;
    let audioFormat = 0;
    let channels = 0;
    let sampleRate = 0;
    let bits = 0;
    let dataStart = -1;
    let dataSize = 0;

    let off = 12;
    while (off + 8 <= len) {
      const id = readAsciiTag(view, off);
      const sz = view.getUint32(off + 4, true);
      const bodyStart = off + 8;
      const bodyEnd = Math.min(bodyStart + sz, len);

      if (id === TAG_FMT && !fmtFound && sz >= 16 && bodyEnd - bodyStart >= 16) {
        audioFormat = view.getUint16(bodyStart, true);
        channels = view.getUint16(bodyStart + 2, true);
        sampleRate = view.getUint32(bodyStart + 4, true);
        bits = view.getUint16(bodyStart + 14, true);
        if (audioFormat === 0xfffe && sz >= 40 && bodyStart + 26 <= len) {
          audioFormat = view.getUint16(bodyStart + 24, true);
        }
        fmtFound = true;
      } else if (id === TAG_DATA && dataStart < 0) {
        dataStart = bodyStart;
        dataSize = Math.max(0, Math.min(sz, len - bodyStart));
      }

      const next = bodyStart + sz + (sz & 1);
      if (next <= off) break; // defensive progress guard (sz >= 0 already guarantees progress)
      off = next;
    }

    if (!fmtFound || dataStart < 0 || channels <= 0 || sampleRate <= 0) return null;

    let bytesPerSample = 0;
    if (audioFormat === 1) {
      if (bits === 16) bytesPerSample = 2;
      else if (bits === 24) bytesPerSample = 3;
      else if (bits === 32) bytesPerSample = 4;
      else return null;
    } else if (audioFormat === 3) {
      if (bits === 32) bytesPerSample = 4;
      else return null;
    } else {
      return null;
    }

    const frameStride = bytesPerSample * channels;
    if (frameStride <= 0) return null;
    const totalFrames = Math.floor(dataSize / frameStride);
    const mono = new Float32Array(totalFrames);
    const dataLimit = dataStart + totalFrames * frameStride;

    for (let i = 0; i < totalFrames; i += 1) {
      const frameBase = dataStart + i * frameStride;
      if (frameBase + frameStride > dataLimit || frameBase + frameStride > len) break;
      let sum = 0;
      for (let c = 0; c < channels; c += 1) {
        const s = frameBase + c * bytesPerSample;
        if (audioFormat === 3) {
          sum += view.getFloat32(s, true);
        } else if (bytesPerSample === 2) {
          sum += view.getInt16(s, true) / 32768;
        } else if (bytesPerSample === 3) {
          const b0 = view.getUint8(s);
          const b1 = view.getUint8(s + 1);
          const b2 = view.getUint8(s + 2);
          let raw = b0 | (b1 << 8) | (b2 << 16);
          if ((raw & 0x800000) !== 0) raw -= 0x1000000;
          sum += raw / 8388608;
        } else {
          sum += view.getInt32(s, true) / 2147483648;
        }
      }
      mono[i] = sum / channels;
    }

    return { samples: mono, sampleRate, channels };
  } catch {
    return null;
  }
}
