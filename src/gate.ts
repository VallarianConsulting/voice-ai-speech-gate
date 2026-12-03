import { Buffer } from 'node:buffer';
import { decodeWav } from './wav.js';
import type { DecodedPcm } from './wav.js';
import { measureSpeechEnergy, UNKNOWN_REPORT } from './energy.js';
import type { SpeechEnergyReport, SpeechEnergyVerdict } from './energy.js';
import { DailyCap, QuotaExceededError } from './quota.js';
import type { ReserveOutcome } from './quota.js';
import type { RunConfig } from './config.js';

/**
 * The decision a speech route needs before it spends money:
 *
 *   1. measure the audio - a recording with no speech energy in it is not worth
 *      a provider call at all;
 *   2. check the user's daily cap, and only count the attempt when a provider
 *      call is actually about to happen;
 *   3. call the provider; if it produces no result, give the unit back;
 *   4. when the provider returns "success, nothing recognised", decide from the
 *      audio whether that was silence or a real attempt that simply did not
 *      match - the provider cannot tell those apart.
 *
 * The order is fixed here: gate, then cap, then count, then call. A route that
 * counted before measuring charges a learner for a file that was never sent
 * anywhere.
 *
 * This package does not decide who is on a metered plan - that is the caller's
 * subscription model. It is told, through `metered`.
 */

export interface ProviderResult {
  /** Text the provider recognised; empty when it recognised nothing. */
  recognizedText: string;
  /** Number of recognised words. */
  wordCount: number;
}

export interface RecognitionTarget {
  /** Mono PCM when it could be decoded here; null when the upload was not decodable. */
  pcm: DecodedPcm | null;
  /** The bytes as they arrived, for a provider that takes its own container. */
  audio: Buffer;
}

/** Anything that produces a recognition result - an HTTP API, a local model, a test double. */
export interface SpeechProvider {
  recognize(target: RecognitionTarget): Promise<ProviderResult>;
}

export type GateOutcome =
  | 'scored'            // provider answered with real text
  | 'no_speech'         // nothing recognised, and the audio had no speech energy
  | 'possible_mismatch' // nothing recognised, but the audio was speech-level: someone said something
  | 'skipped_by_gate'   // never called: the gate found silence
  | 'capped'            // never called: daily allowance reached
  | 'provider_failed';  // called, no result produced; the unit was refunded

export interface GateDecision {
  outcome: GateOutcome;
  verdict: SpeechEnergyVerdict;
  report: SpeechEnergyReport;
  called: boolean;
  counted: boolean;
  refunded: boolean;
  metered: boolean;
  userId: string;
  recognizedText?: string;
}

export interface GateInput {
  userId: string;
  audio: Buffer;
  /** false = an unmetered plan: never counted, never refused by the cap. Default true. */
  metered?: boolean;
}

export interface GateDeps {
  config: RunConfig;
  cap: DailyCap;
  /** Optional: converts webm/mp4/ogg to PCM WAV. Absent = WAV only. */
  transcode?: (b: Buffer) => Promise<Buffer>;
}

/**
 * "Success but nothing recognised" is what a speech API returns for BOTH a
 * silent recording and a speaker saying a real word that is not the target.
 * Measured live against a production key: a spoken phrase and two seconds of
 * silence produced identical response shapes. So the audio decides, not the API.
 */
export function emptyResultOutcome(verdict: SpeechEnergyVerdict): 'no_speech' | 'possible_mismatch' {
  if (verdict === 'clear' || verdict === 'borderline') return 'possible_mismatch';
  // Measured silence stays no speech. Undecodable audio keeps the provider's
  // own verdict: we do not invent a fact about a file we could not read.
  return 'no_speech';
}

const PUNCT_OR_SYMBOL = /^[\p{P}\p{S}]$/u;

/**
 * "Nothing was actually recognised": no words, or text that is empty or
 * punctuation-only once spaces are stripped. Deliberately NOT a score threshold -
 * a real, low-scoring attempt must still be scored, not flagged.
 */
export function isNothingRecognized(recognizedText: string, wordCount: number): boolean {
  if (wordCount > 0) return false;
  const stripped = recognizedText.replace(/\s+/g, '');
  if (stripped === '') return true;
  for (const ch of stripped) {
    if (!PUNCT_OR_SYMBOL.test(ch)) return false;
  }
  return true;
}

/** Decode once. A decode or transcode failure is 'unknown' (fail open), never 'silent'. */
async function decodeAudio(audio: Buffer, deps: GateDeps): Promise<{ pcm: DecodedPcm | null; report: SpeechEnergyReport }> {
  try {
    let pcm = decodeWav(audio);
    if (!pcm && deps.transcode) pcm = decodeWav(await deps.transcode(audio));
    return { pcm, report: pcm ? measureSpeechEnergy(pcm, deps.config) : UNKNOWN_REPORT };
  } catch {
    return { pcm: null, report: UNKNOWN_REPORT };
  }
}

export async function runSpeechGate(
  input: GateInput,
  provider: SpeechProvider,
  deps: GateDeps,
): Promise<GateDecision> {
  const metered = input.metered !== false;
  const { pcm, report } = await decodeAudio(input.audio, deps);

  const base: GateDecision = {
    outcome: 'scored',
    verdict: report.verdict,
    report,
    called: false,
    counted: false,
    refunded: false,
    metered,
    userId: input.userId,
  };

  // 1. The gate: only audio positively measured as silent is skipped.
  if (report.verdict === 'silent') return { ...base, outcome: 'skipped_by_gate' };

  // 2. The cap: refused here means no provider call and nothing counted.
  let reservation: ReserveOutcome | null = null;
  if (metered) {
    try {
      reservation = await deps.cap.reserve(input.userId);
      base.counted = reservation.counted;
    } catch (error) {
      if (error instanceof QuotaExceededError) return { ...base, outcome: 'capped' };
      throw error; // fail-open already returned inside reserve; anything else belongs to the caller
    }
  }

  // 3. The call. No result produced means the user keeps the allowance.
  try {
    const result = await provider.recognize({ pcm, audio: input.audio });
    base.called = true;
    // 4. Empty result: the audio decides whether that was silence or a mismatch.
    if (isNothingRecognized(result.recognizedText, result.wordCount)) {
      return { ...base, outcome: emptyResultOutcome(report.verdict), recognizedText: result.recognizedText };
    }
    return { ...base, outcome: 'scored', recognizedText: result.recognizedText };
  } catch {
    base.called = true;
    if (base.counted) {
      if (reservation) await deps.cap.refund(input.userId, reservation.dayKey);
      base.refunded = true;
    }
    return { ...base, outcome: 'provider_failed' };
  }
}
