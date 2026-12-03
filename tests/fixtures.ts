import { Buffer } from 'node:buffer';

/**
 * Every fixture is generated in code. No real recordings: a public repo cannot
 * carry a learner's audio, and a test that depends on a sample file quietly
 * stops proving anything when the file goes away.
 */

export interface WavOptions {
  sampleRate?: number;
  bits?: number;
  format?: number; // 1 = integer PCM, 3 = IEEE float
  channels?: number;
  /** Write 0xFFFFFFFF as the data size, like a streamed WAV that does not know its length. */
  streamedDataSize?: boolean;
  /** Insert a junk chunk of odd size before data, followed by its pad byte. */
  junkChunk?: number;
}

export function buildWav(samples: Float32Array, opts: WavOptions = {}): Buffer {
  const rate = opts.sampleRate ?? 16000;
  const bits = opts.bits ?? 16;
  const format = opts.format ?? 1;
  const channels = opts.channels ?? 1;
  const bytes = bits / 8;
  const dataLen = samples.length * bytes;

  const out: number[] = [];
  const pushStr = (s: string): void => { for (const ch of s) out.push(ch.charCodeAt(0)); };
  const pushU32 = (n: number): void => { for (let i = 0; i < 4; i++) out.push((n >>> (8 * i)) & 0xff); };
  const pushU16 = (n: number): void => { out.push(n & 0xff, (n >>> 8) & 0xff); };

  const bodyLen = 4 + 8 + 16 + 8 + dataLen + (opts.junkChunk ? 8 + opts.junkChunk + (opts.junkChunk % 2) : 0);
  pushStr('RIFF');
  pushU32(4 + bodyLen);
  pushStr('WAVE');
  pushStr('fmt ');
  pushU32(16);
  pushU16(format);
  pushU16(channels);
  pushU32(rate);
  pushU32(rate * channels * bytes);
  pushU16(channels * bytes);
  pushU16(bits);

  if (opts.junkChunk) {
    pushStr('junk');
    pushU32(opts.junkChunk);
    for (let i = 0; i < opts.junkChunk + (opts.junkChunk % 2); i++) out.push(0x21);
  }

  pushStr('data');
  pushU32(opts.streamedDataSize ? 0xffffffff : dataLen);

  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    if (format === 3) {
      const b = Buffer.alloc(4);
      b.writeFloatLE(v);
      for (const x of b) out.push(x);
    } else if (bits === 8) {
      out.push(Math.max(0, Math.min(255, Math.round(v * 128) + 128))); // clamp: full scale must not wrap to 0
    } else if (bits === 16) {
      const b = Buffer.alloc(2);
      b.writeInt16LE(Math.round(v * 32768));
      for (const x of b) out.push(x);
    } else if (bits === 24) {
      const b = Buffer.alloc(3);
      b.writeIntLE(Math.round(v * 8388608), 0, 3);
      for (const x of b) out.push(x);
    } else {
      const b = Buffer.alloc(4);
      b.writeInt32LE(Math.round(v * 2147483648));
      for (const x of b) out.push(x);
    }
  }

  return Buffer.from(out);
}

/** Digital silence: the noise floor is exactly zero, peak near -inf dBFS. */
export function silence(ms = 1000, rate = 16000): Buffer {
  const n = Math.round((rate * ms) / 1000);
  return buildWav(new Float32Array(n), { sampleRate: rate });
}

/** Quiet broadband noise, RMS at `targetDbfs` - here -62, comfortably under the silent threshold. */
export function quietNoise(ms = 1000, targetDbfs = -62, rate = 16000): Buffer {
  const n = Math.round((rate * ms) / 1000);
  const amp = Math.pow(10, targetDbfs / 20) * Math.sqrt(3); // uniform noise RMS is amplitude / sqrt(3)
  const s = new Float32Array(n);
  // Deterministic pseudo-noise: reproducible, so a failure is reproducible too.
  let x = 12345;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) % 2147483648;
    s[i] = ((x / 2147483648) * 2 - 1) * amp;
  }
  return buildWav(s, { sampleRate: rate });
}

/** A tone burst at roughly speech level (-19 dBFS RMS): the "someone is talking" control. */
export function toneBurst(ms = 800, targetDbfs = -19, rate = 16000): Buffer {
  const n = Math.round((rate * ms) / 1000);
  // A pure sine's RMS is amplitude / sqrt(2), so scale the amplitude to hit the target RMS.
  const amp = Math.pow(10, targetDbfs / 20) * Math.SQRT2;
  const s = new Float32Array(n);
  for (let i = 0; i < n; i++) s[i] = amp * Math.sin((2 * Math.PI * 220 * i) / rate);
  return buildWav(s, { sampleRate: rate });
}

/** Speech-level energy for 90 ms only: active, but too thin to call a clear utterance. */
export function tooShortSpeech(activeMs = 90, targetDbfs = -19, rate = 16000): Buffer {
  const total = Math.round((rate * 1000) / 1000);
  const active = Math.round((rate * activeMs) / 1000);
  const amp = Math.pow(10, targetDbfs / 20) * Math.SQRT2;
  const s = new Float32Array(total);
  for (let i = 0; i < active; i++) s[i] = amp * Math.sin((2 * Math.PI * 220 * i) / rate);
  return buildWav(s, { sampleRate: rate });
}
