import { describe, it } from 'node:test';
import assert from 'node:assert';
import { emptyResultOutcome, isNothingRecognized, runSpeechGate } from '../src/gate.ts';
import type { ProviderResult } from '../src/gate.ts';
import { DailyCap, InMemoryQuotaStore } from '../src/quota.ts';
import { DEFAULTS } from '../src/config.ts';
import { quietNoise, silence, toneBurst } from './fixtures.ts';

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
    assert.strictEqual(d.outcome, 'skipped_by_gate');
    assert.strictEqual(p.calls.length, 0);
    assert.strictEqual(d.counted, false);
  });

  it('speech-level audio is counted and scored', async () => {
    const p = makeProvider(saidText);
    const cap = makeCap(2);
    const d = await runSpeechGate({ userId: 'user-a', audio: toneBurst(800, -19) }, p, { config: DEFAULTS, cap });
    assert.strictEqual(d.outcome, 'scored');
    assert.strictEqual(d.recognizedText, 'hello there');
    assert.strictEqual(d.counted, true);
    assert.strictEqual(await cap.usage('user-a'), 1);
  });

  it('a provider that produces no result gets the unit back', async () => {
    const p = makeProvider(blewUp);
    const cap = makeCap(1);
    const d = await runSpeechGate({ userId: 'user-a', audio: toneBurst(800, -19) }, p, { config: DEFAULTS, cap });
    assert.strictEqual(d.outcome, 'provider_failed');
    assert.strictEqual(d.refunded, true);
    assert.strictEqual(await cap.usage('user-a'), 0);
    // The allowance is still there, so the next attempt is allowed.
    const d2 = await runSpeechGate({ userId: 'user-a', audio: toneBurst(800, -19) }, p, { config: DEFAULTS, cap });
    assert.strictEqual(d2.counted, true);
  });

  it('a result the provider did bill for is NOT refunded, and the audio decides what it was', async () => {
    const p = makeProvider(saidNothing);
    const cap = makeCap(2);
    // Speech-level energy, nothing recognised: someone said something that was not the target.
    const d = await runSpeechGate({ userId: 'user-a', audio: toneBurst(800, -19) }, p, { config: DEFAULTS, cap });
    assert.strictEqual(d.outcome, 'possible_mismatch');
    assert.strictEqual(d.refunded, false);
    assert.strictEqual(await cap.usage('user-a'), 1);
    // Quiet noise, nothing recognised: it really was silence.
    const d2 = await runSpeechGate({ userId: 'user-b', audio: quietNoise(1000, -48) }, p, { config: DEFAULTS, cap });
    assert.strictEqual(d2.verdict, 'borderline');
    assert.strictEqual(d2.outcome, 'possible_mismatch');
    const d3 = await runSpeechGate({ userId: 'user-c', audio: quietNoise(1000, -62) }, p, { config: DEFAULTS, cap });
    assert.strictEqual(d3.outcome, 'skipped_by_gate'); // never reached the provider at all
  });

  it('undecodable audio still reaches the provider (fail open), and keeps the provider verdict', async () => {
    const p = makeProvider(saidNothing);
    const cap = makeCap(2);
    const d = await runSpeechGate({ userId: 'user-a', audio: Buffer.from('webm bytes, not a WAV') }, p, { config: DEFAULTS, cap });
    assert.strictEqual(d.verdict, 'unknown');
    assert.strictEqual(d.called, true);
    assert.strictEqual(d.outcome, 'no_speech');
    assert.strictEqual(await cap.usage('user-a'), 1);
  });

  it('the cap refuses before any call is made', async () => {
    const p = makeProvider(saidText);
    const cap = makeCap(1);
    await cap.reserve('user-a');
    const d = await runSpeechGate({ userId: 'user-a', audio: toneBurst(800, -19) }, p, { config: DEFAULTS, cap });
    assert.strictEqual(d.outcome, 'capped');
    assert.strictEqual(p.calls.length, 0);
    assert.strictEqual(d.counted, false);
  });

  it('skipped audio does not spend the allowance, even when the day is nearly full', async () => {
    const p = makeProvider(saidText);
    const cap = makeCap(1);
    await runSpeechGate({ userId: 'user-a', audio: silence() }, p, { config: DEFAULTS, cap });
    const d = await runSpeechGate({ userId: 'user-a', audio: toneBurst(800, -19) }, p, { config: DEFAULTS, cap });
    assert.strictEqual(d.outcome, 'scored');
    assert.strictEqual(await cap.usage('user-a'), 1);
  });

  it('an unmetered plan is never counted and never refused', async () => {
    const p = makeProvider(blewUp);
    const cap = makeCap(1);
    const d = await runSpeechGate({ userId: 'user-a', audio: toneBurst(800, -19), metered: false }, p, { config: DEFAULTS, cap });
    assert.strictEqual(d.outcome, 'provider_failed');
    assert.strictEqual(d.counted, false);
    assert.strictEqual(d.refunded, false); // nothing was taken, so there is nothing to give back
    assert.strictEqual(await cap.usage('user-a'), 0);
  });

  it('a non-WAV upload is measured through the transcoder, and a failing transcoder never becomes silent', async () => {
    const p = makeProvider(saidText);
    const cap = makeCap(2);
    const d = await runSpeechGate({ userId: 'user-a', audio: Buffer.from('webm bytes') }, p, {
      config: DEFAULTS,
      cap,
      transcode: async () => toneBurst(800, -19),
    });
    assert.strictEqual(d.verdict, 'clear');
    assert.strictEqual(d.outcome, 'scored');

    const d2 = await runSpeechGate({ userId: 'user-b', audio: Buffer.from('webm bytes') }, p, {
      config: DEFAULTS,
      cap,
      transcode: async () => { throw new Error('no transcoder here'); },
    });
    assert.strictEqual(d2.verdict, 'unknown');
    assert.strictEqual(d2.outcome, 'scored'); // still called: fail open
  });
});

describe('the nothing-recognised test', () => {
  it('flags empty and punctuation-only text, not low scores', () => {
    assert.strictEqual(isNothingRecognized('', 0), true);
    assert.strictEqual(isNothingRecognized('  ', 0), true);
    assert.strictEqual(isNothingRecognized('.', 0), true);
    assert.strictEqual(isNothingRecognized(' !? ', 0), true);
    assert.strictEqual(isNothingRecognized('hola', 0), false); // text with no word count is still text
    assert.strictEqual(isNothingRecognized('.', 1), false);
  });

  it('maps verdicts to outcomes', () => {
    assert.strictEqual(emptyResultOutcome('silent'), 'no_speech');
    assert.strictEqual(emptyResultOutcome('unknown'), 'no_speech');
    assert.strictEqual(emptyResultOutcome('clear'), 'possible_mismatch');
    assert.strictEqual(emptyResultOutcome('borderline'), 'possible_mismatch');
  });
});

describe('a provider failure never refunds a unit that was never taken', () => {
  it('fail-open pass: counted stays false, so nothing is handed back', async () => {
    const store = {
      reserve: async () => { throw new Error('connection refused'); },
      refund: async (u: string, dayKey: string) => { if (dayKey !== '2026-12-03') throw new Error('wrong day'); },
      usage: async () => 0,
    };
    const cap = new DailyCap(store, { limit: 1, clock, failOpen: true, log: () => {} });
    const p = makeProvider(blewUp);
    const d = await runSpeechGate({ userId: 'user-a', audio: toneBurst(800, -19) }, p, { config: DEFAULTS, cap });
    assert.strictEqual(d.outcome, 'provider_failed');
    assert.strictEqual(d.counted, false);   // the pass granted the call without spending anything
    assert.strictEqual(d.refunded, false);  // so there is nothing to refund
  });

  it('a call that crosses midnight is refunded to the day it was charged on', async () => {
    let day = '2026-12-03';
    const store = new InMemoryQuotaStore();
    const cap = new DailyCap(store, { limit: 1, clock: { dayKey: () => day }, log: () => {} });
    const p = makeProvider(blewUp);
    const d = await runSpeechGate({ userId: 'user-a', audio: toneBurst(800, -19) }, p, { config: DEFAULTS, cap });
    assert.strictEqual(d.outcome, 'provider_failed');
    day = '2026-12-04';
    assert.strictEqual(await store.usage('user-a', '2026-12-03'), 0); // the spent day was given back
    assert.strictEqual(await store.usage('user-a', '2026-12-04'), 0); // the new day was not touched
  });
});
