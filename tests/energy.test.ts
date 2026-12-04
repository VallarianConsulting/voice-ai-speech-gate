import { describe, it } from 'node:test';
import assert from 'node:assert';
import { analyzeAudioEnergy, measureSpeechEnergy } from '../src/energy.ts';
import { decodeWav } from '../src/wav.ts';
import { DEFAULTS } from '../src/config.ts';
import { buildWav, quietNoise, silence, toneBurst, tooShortSpeech } from './fixtures.ts';

const cfg = DEFAULTS;

describe('measureSpeechEnergy', () => {
  it('digital silence is silent', () => {
    const r = measureSpeechEnergy(decode(silence()), cfg);
    assert.strictEqual(r.verdict, 'silent');
    assert.strictEqual(r.peakFrameDbfs, null); // nothing to measure
    assert.strictEqual(r.activeMs, 0);
    assert.strictEqual(Math.round(r.durationMs), 1000);
  });

  it('quiet noise at -62 dBFS is silent', () => {
    const r = measureSpeechEnergy(decode(quietNoise(1000, -62)), cfg);
    assert.strictEqual(r.verdict, 'silent');
    assert.notStrictEqual(r.peakFrameDbfs, null);
    assert.ok(r.peakFrameDbfs! < cfg.silentPeakFrameDbfs);
  });

  it('a tone burst at speech level is clear', () => {
    const r = measureSpeechEnergy(decode(toneBurst(800, -19)), cfg);
    assert.strictEqual(r.verdict, 'clear');
    assert.ok(r.activeMs >= cfg.minActiveMs);
    assert.ok(r.peakFrameDbfs! > cfg.activeFrameDbfs);
  });

  it('90 ms of speech-level audio is active but too thin: borderline, not clear', () => {
    const r = measureSpeechEnergy(decode(tooShortSpeech(90)), cfg);
    assert.strictEqual(r.verdict, 'borderline');
    assert.ok(r.activeMs >= cfg.frameMs);
    assert.ok(r.activeMs < cfg.minActiveMs); // it never reaches the clear line
  });

  // The guard has to be able to fail, or it is just a constant.
  it('does not call everything silent: -48 dBFS is above the silent line', () => {
    const r = measureSpeechEnergy(decode(quietNoise(1000, -48)), cfg);
    assert.notStrictEqual(r.verdict, 'silent');
    assert.strictEqual(r.verdict, 'borderline');
  });

  it('audio shorter than one frame is unknown, not silent', () => {
    const r = measureSpeechEnergy(decode(buildWav(new Float32Array([0.5]))), cfg);
    assert.strictEqual(r.verdict, 'unknown');
    assert.strictEqual(r.peakFrameDbfs, null);
  });
});

describe('analyzeAudioEnergy (fail open)', () => {
  it('undecodable input with no transcoder is unknown', async () => {
    const r = await analyzeAudioEnergy(Buffer.from('webm bytes, not a WAV'), cfg);
    assert.strictEqual(r.verdict, 'unknown');
  });

  it('a transcoder that throws still yields unknown, never silent', async () => {
    const r = await analyzeAudioEnergy(
      Buffer.from('webm bytes'),
      cfg,
      async () => { throw new Error('no ffmpeg binary'); },
    );
    assert.strictEqual(r.verdict, 'unknown');
  });

  it('a transcoder that works is measured normally', async () => {
    const r = await analyzeAudioEnergy(Buffer.from('webm bytes'), cfg, async () => toneBurst(600, -19));
    assert.strictEqual(r.verdict, 'clear');
  });

  it('silence stays silent even with a transcoder available', async () => {
    const r = await analyzeAudioEnergy(silence(), cfg, async (b) => b);
    assert.strictEqual(r.verdict, 'silent');
  });
});

function decode(buf: Buffer) {
  const pcm = decodeWav(buf);
  if (!pcm) throw new Error('fixture did not decode');
  return pcm;
}
