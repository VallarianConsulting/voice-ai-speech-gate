/**
 * Minimal RIFF/WAVE decoder: PCM integer (8/16/24/32-bit) or 32-bit float,
 * any channel count, downmixed to mono floats in -1..1.
 *
 * Returns null for anything it cannot decode. Callers must treat null as
 * "unknown", never as "silent": a decoder failure is our problem, not evidence
 * about the speaker.
 */

export interface WavFormat {
  format: number;   // 1 = integer PCM, 3 = IEEE float
  channels: number;
  rate: number;
  bits: number;
}

export interface DecodedPcm {
  samples: Float32Array; // mono, -1..1
  sampleRate: number;
}

const INT_BITS = [8, 16, 24, 32];

export function decodeWav(buf: Buffer): DecodedPcm | null {
  if (
    buf.length < 44 ||
    buf.toString('ascii', 0, 4) !== 'RIFF' ||
    buf.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    return null;
  }

  let fmt: WavFormat | null = null;
  let offset = 12;

  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    let size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;

    if (id === 'fmt ' && body + 16 <= buf.length) {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        rate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      if (!fmt || fmt.channels < 1 || fmt.rate < 1) return null;
      // Streamed WAVs declare a data size of 0 or 0xFFFFFFFF; the samples run
      // to the end of the buffer. Trust the buffer, not the header.
      if (size === 0 || size === 0xffffffff || body + size > buf.length) {
        size = buf.length - body;
      }
      return pcmToMono(buf, body, size, fmt);
    }

    // RIFF chunks are word-aligned: an odd-sized chunk is followed by a pad byte.
    offset = body + size + (size % 2);
  }

  return null;
}

function pcmToMono(buf: Buffer, start: number, size: number, fmt: WavFormat): DecodedPcm | null {
  const bytes = fmt.bits / 8;
  const isFloat = fmt.format === 3 && fmt.bits === 32;
  const isInt = fmt.format === 1 && INT_BITS.includes(fmt.bits);
  if (!isFloat && !isInt) return null;

  const frameBytes = bytes * fmt.channels;
  const frames = Math.floor(size / frameBytes);
  const out = new Float32Array(frames);

  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < fmt.channels; c++) {
      const p = start + i * frameBytes + c * bytes;
      let v: number;
      if (isFloat) v = buf.readFloatLE(p);
      else if (fmt.bits === 8) v = (buf.readUInt8(p) - 128) / 128; // 8-bit WAV is unsigned
      else if (fmt.bits === 16) v = buf.readInt16LE(p) / 32768;
      else if (fmt.bits === 24) v = buf.readIntLE(p, 3) / 8388608;
      else v = buf.readInt32LE(p) / 2147483648;
      sum += v;
    }
    out[i] = sum / fmt.channels;
  }

  return { samples: out, sampleRate: fmt.rate };
}
