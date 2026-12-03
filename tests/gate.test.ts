import { describe, expect, it } from 'vitest';
import { emptyResultOutcome, isNothingRecognized, runSpeechGate } from '../src/gate.js';
import type { ProviderResult } from '../src/gate.js';
import { DailyCap, InMemoryQuotaStore } from '../src/quota.js';
import { DEFAULTS } from '../src/config.js';
import { quietNoise, silence, toneBurst } from './fixtures.js';

const clock = { dayKey: () => '2026-12-03' };
const makeCap = (limit: number) => new DailyCap(new InMemoryQuotaStore(), { limit, clock, log: () => {} });

function makeProvider(impl: (samples: number) => Promise<ProviderResult>) {
  const calls: number[] = [];
  return {
    calls,
    recognize: async (target: { pcm: { samples: Float32Array } | null; audio: Buffer }): Promise<ProviderResult> => {
      calls.push(target.pcm?.samples.length ?? -1);
      return impl(target.pcm?.samples.length ?? -1);
    },
  };
}

const saidText = async (samples: number) => ({ recognizedText: 'hello there', wordCount: 2 });
const saidNothing = async (samples: number) => ({ recognizedText: '.', wordCount: 0 });
const blewUp = async () => { throw new Error('upstream timeout'); };

describe('runSpeechGate', () => {
  it('silence is skipped and is never counted', async () => {
    const p = makeProvider(saidText);
    const d = await runSpeechGate({ userId: 'user-a', audio: silence() }, p, {
      config: DEFAULTS,
      cap: makeCap(2),
    });
    expect(d.outcome).toBe('skipped_by_gate');
    expect(p.calls.length).toBe(0);
    expect(d.counted).toBe(false);
  });

  it('speech-level audio is counted and scored', async () => {
    const p = makeProvider(saidText);
    const cap = makeCap(2);
    const d = await runSpeechGate({ userId: 'user-a', audio: toneBurst(800, -19) }, p, { config: DEFAULTS, cap });
    expect(d.outcome).toBe('scored');
    expect(d.recognizedText).toBe('hello there');
    expect(d.counted).toBe(true);
    expect(await cap.usage('user-a')).toBe(1);
  });

  it('a provider that produces no result gets the unit back', async () => {
    const p = makeProvider(blewUp);
    const cap = makeCap(1);
    const d = await runSpeechGate({ userId: 'user-a', audio: toneBurst(800, -19) }, p, { config: DEFAULTS, cap });
    expect(d.outcome).toBe('provider_failed');
    expect(d.refunded).toBe(true);
    expect(await cap.usage('user-a')).toBe(0);
    // The allowance is still there, so the next attempt is allowed.
    const d2 = await runSpeechGate({ userId: 'user-a', audio: toneBurst(800, -19) }, p, { config: DEFAULTS, cap });
    expect(d2.counted).toBe(true);
  });

  it('a result the provider did bill for is NOT refunded, and the audio decides what it was', async () => {
    const p = makeProvider(saidNothing);
    const cap = makeCap(2);
    // Speech-level energy, nothing recognised: someone said something that was not the target.
    const d = await runSpeechGate({ userId: 'user-a', audio: toneBurst(800, -19) }, p, { config: DEFAULTS, cap });
    expect(d.outcome).toBe('possible_mismatch');
    expect(d.refunded).toBe(false);
    expect(await cap.usage('user-a')).toBe(1);
    // Quiet noise, nothing recognised: it really was silence.
    const d2 = await runSpeechGate({ userId: 'user-b', audio: quietNoise(1000, -48) }, p, { config: DEFAULTS, cap });
    expect(d2.verdict).toBe('borderline');
    expect(d2.outcome).toBe('possible_mismatch');
    const d3 = await runSpeechGate({ userId: 'user-c', audio: quietNoise(1000, -62) }, p, { config: DEFAULTS, cap });
    expect(d3.outcome).toBe('skipped_by_gate'); // never reached the provider at all
  });

  it('undecodable audio still reaches the provider (fail open), and keeps the provider verdict', async () => {
    const p = makeProvider(saidNothing);
    const cap = makeCap(2);
    const d = await runSpeechGate({ userId: 'user-a', audio: Buffer.from('webm bytes, not a WAV') }, p, { config: DEFAULTS, cap });
    expect(d.verdict).toBe('unknown');
    expect(d.called).toBe(true);
    expect(d.outcome).toBe('no_speech');
    expect(await cap.usage('user-a')).toBe(1);
  });

  it('the cap refuses before any call is made', async () => {
    const p = makeProvider(saidText);
    const cap = makeCap(1);
    await cap.reserve('user-a');
    const d = await runSpeechGate({ userId: 'user-a', audio: toneBurst(800, -19) }, p, { config: DEFAULTS, cap });
    expect(d.outcome).toBe('capped');
    expect(p.calls.length).toBe(0);
    expect(d.counted).toBe(false);
  });

  it('skipped audio does not spend the allowance, even when the day is nearly full', async () => {
    const p = makeProvider(saidText);
    const cap = makeCap(1);
    await runSpeechGate({ userId: 'user-a', audio: silence() }, p, { config: DEFAULTS, cap });
    const d = await runSpeechGate({ userId: 'user-a', audio: toneBurst(800, -19) }, p, { config: DEFAULTS, cap });
    expect(d.outcome).toBe('scored');
    expect(await cap.usage('user-a')).toBe(1);
  });

  it('an unmetered plan is never counted and never refused', async () => {
    const p = makeProvider(blewUp);
    const cap = makeCap(1);
    const d = await runSpeechGate({ userId: 'user-a', audio: toneBurst(800, -19), metered: false }, p, { config: DEFAULTS, cap });
    expect(d.outcome).toBe('provider_failed');
    expect(d.counted).toBe(false);
    expect(d.refunded).toBe(false); // nothing was taken, so there is nothing to give back
    expect(await cap.usage('user-a')).toBe(0);
  });

  it('a non-WAV upload is measured through the transcoder, and a failing transcoder never becomes silent', async () => {
    const p = makeProvider(saidText);
    const cap = makeCap(2);
    const d = await runSpeechGate({ userId: 'user-a', audio: Buffer.from('webm bytes') }, p, {
      config: DEFAULTS,
      cap,
      transcode: async () => toneBurst(800, -19),
    });
    expect(d.verdict).toBe('clear');
    expect(d.outcome).toBe('scored');

    const d2 = await runSpeechGate({ userId: 'user-b', audio: Buffer.from('webm bytes') }, p, {
      config: DEFAULTS,
      cap,
      transcode: async () => { throw new Error('no transcoder here'); },
    });
    expect(d2.verdict).toBe('unknown');
    expect(d2.outcome).toBe('scored'); // still called: fail open
  });
});

describe('the nothing-recognised test', () => {
  it('flags empty and punctuation-only text, not low scores', () => {
    expect(isNothingRecognized('', 0)).toBe(true);
    expect(isNothingRecognized('  ', 0)).toBe(true);
    expect(isNothingRecognized('.', 0)).toBe(true);
    expect(isNothingRecognized(' !? ', 0)).toBe(true);
    expect(isNothingRecognized('hola', 0)).toBe(false); // text with no word count is still text
    expect(isNothingRecognized('.', 1)).toBe(false);
  });

  it('maps verdicts to outcomes', () => {
    expect(emptyResultOutcome('silent')).toBe('no_speech');
    expect(emptyResultOutcome('unknown')).toBe('no_speech');
    expect(emptyResultOutcome('clear')).toBe('possible_mismatch');
    expect(emptyResultOutcome('borderline')).toBe('possible_mismatch');
  });
});
