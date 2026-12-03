import { describe, expect, it } from 'vitest';
import { analyzeAudioEnergy, measureSpeechEnergy } from '../src/energy.js';
import { decodeWav } from '../src/wav.js';
import { DEFAULTS } from '../src/config.js';
import { buildWav, quietNoise, silence, toneBurst, tooShortSpeech } from './fixtures.js';

const cfg = DEFAULTS;

describe('measureSpeechEnergy', () => {
  it('digital silence is silent', () => {
    const r = measureSpeechEnergy(decode(silence()), cfg);
    expect(r.verdict).toBe('silent');
    expect(r.peakFrameDbfs).toBeNull(); // nothing to measure
    expect(r.activeMs).toBe(0);
    expect(Math.round(r.durationMs)).toBe(1000);
  });

  it('quiet noise at -62 dBFS is silent', () => {
    const r = measureSpeechEnergy(decode(quietNoise(1000, -62)), cfg);
    expect(r.verdict).toBe('silent');
    expect(r.peakFrameDbfs).not.toBeNull();
    expect(r.peakFrameDbfs!).toBeLessThan(cfg.silentPeakFrameDbfs);
  });

  it('a tone burst at speech level is clear', () => {
    const r = measureSpeechEnergy(decode(toneBurst(800, -19)), cfg);
    expect(r.verdict).toBe('clear');
    expect(r.activeMs).toBeGreaterThanOrEqual(cfg.minActiveMs);
    expect(r.peakFrameDbfs!).toBeGreaterThan(cfg.activeFrameDbfs);
  });

  it('90 ms of speech-level audio is active but too thin: borderline, not clear', () => {
    const r = measureSpeechEnergy(decode(tooShortSpeech(90)), cfg);
    expect(r.verdict).toBe('borderline');
    expect(r.activeMs).toBeGreaterThanOrEqual(cfg.frameMs);
    expect(r.activeMs).toBeLessThan(cfg.minActiveMs); // it never reaches the clear line
  });

  // The guard has to be able to fail, or it is just a constant.
  it('does not call everything silent: -48 dBFS is above the silent line', () => {
    const r = measureSpeechEnergy(decode(quietNoise(1000, -48)), cfg);
    expect(r.verdict).not.toBe('silent');
    expect(r.verdict).toBe('borderline');
  });

  it('audio shorter than one frame is unknown, not silent', () => {
    const r = measureSpeechEnergy(decode(buildWav(new Float32Array([0.5]))), cfg);
    expect(r.verdict).toBe('unknown');
    expect(r.peakFrameDbfs).toBeNull();
  });
});

describe('analyzeAudioEnergy (fail open)', () => {
  it('undecodable input with no transcoder is unknown', async () => {
    const r = await analyzeAudioEnergy(Buffer.from('webm bytes, not a WAV'), cfg);
    expect(r.verdict).toBe('unknown');
  });

  it('a transcoder that throws still yields unknown, never silent', async () => {
    const r = await analyzeAudioEnergy(
      Buffer.from('webm bytes'),
      cfg,
      async () => { throw new Error('no ffmpeg binary'); },
    );
    expect(r.verdict).toBe('unknown');
  });

  it('a transcoder that works is measured normally', async () => {
    const r = await analyzeAudioEnergy(Buffer.from('webm bytes'), cfg, async () => toneBurst(600, -19));
    expect(r.verdict).toBe('clear');
  });

  it('silence stays silent even with a transcoder available', async () => {
    const r = await analyzeAudioEnergy(silence(), cfg, async (b) => b);
    expect(r.verdict).toBe('silent');
  });
});

function decode(buf: Buffer) {
  const pcm = decodeWav(buf);
  if (!pcm) throw new Error('fixture did not decode');
  return pcm;
}
