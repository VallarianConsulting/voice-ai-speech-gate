import { describe, it } from 'node:test';
import assert from 'node:assert';
import { buildWav } from './fixtures.ts';
import { decodeWav } from '../src/wav.ts';

const near = (a: number, b: number, tol: number): boolean => Math.abs(a - b) < tol;

describe('decodeWav', () => {
  it('round-trips 16-bit mono within quantization error', () => {
    const samples = new Float32Array([0, 0.25, -0.25, 0.9, -0.9, 0.001]);
    const pcm = decodeWav(buildWav(samples, { bits: 16 }))!;
    assert.strictEqual(pcm.sampleRate, 16000);
    for (let i = 0; i < samples.length; i++) assert.strictEqual(near(pcm.samples[i], samples[i], 0.0001), true);
  });

  it('reads 8-bit as unsigned (0 is below centre, not negative full scale)', () => {
    const pcm = decodeWav(buildWav(new Float32Array([-1, 0, 1]), { bits: 8 }))!;
    assert.strictEqual(near(pcm.samples[0], -1, 0.01), true);
    assert.strictEqual(near(pcm.samples[1], 0, 0.01), true);
    assert.strictEqual(near(pcm.samples[2], 1, 0.01), true);
  });

  it('reads 24-bit and 32-bit float', () => {
    const p24 = decodeWav(buildWav(new Float32Array([-0.5, 0.5]), { bits: 24 }))!;
    assert.strictEqual(near(p24.samples[0], -0.5, 0.0001), true);
    const pf = decodeWav(buildWav(new Float32Array([-0.75, 0.75]), { format: 3, bits: 32 }))!;
    assert.strictEqual(near(pf.samples[1], 0.75, 0.0001), true);
  });

  it('downmixes stereo to the mean of its channels', () => {
    const interleaved = new Float32Array([0.2, -0.4, 0.6, 0.2]); // L,R,L,R
    const pcm = decodeWav(buildWav(interleaved, { channels: 2 }))!;
    assert.strictEqual(pcm.samples.length, 2);
    assert.strictEqual(near(pcm.samples[0], -0.1, 0.0001), true);
    assert.strictEqual(near(pcm.samples[1], 0.4, 0.0001), true);
  });

  it('decodes a streamed WAV whose header claims a data size of 0xFFFFFFFF', () => {
    const pcm = decodeWav(buildWav(new Float32Array([0.1, 0.2, 0.3]), { streamedDataSize: true }))!;
    assert.strictEqual(pcm.samples.length, 3);
  });

  it('skips an odd-sized chunk using its pad byte and still finds data', () => {
    const pcm = decodeWav(buildWav(new Float32Array([0.5]), { junkChunk: 3 }))!;
    assert.strictEqual(pcm.samples.length, 1);
    assert.strictEqual(near(pcm.samples[0], 0.5, 0.0001), true);
  });

  it('returns null for anything it cannot read - never a guess', () => {
    assert.strictEqual(decodeWav(Buffer.from('not a wav at all........')), null);
    assert.strictEqual(decodeWav(Buffer.from('RIFF\x00\x00\x00\x00WAVE')), null); // header only
    assert.strictEqual(decodeWav(buildWav(new Float32Array([0.1]), { format: 2 })), null); // ADPCM, not supported
    assert.strictEqual(decodeWav(buildWav(new Float32Array([0.1]), { channels: 0 })), null);
  });
});
