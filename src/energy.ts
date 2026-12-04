import { Buffer } from 'node:buffer';
import { decodeWav } from './wav.ts';
import type { DecodedPcm } from './wav.ts';
import type { GateConfig } from './config.ts';

/**
 * "Is there any speech energy in this recording at all?" - answered from the
 * samples, before a paid speech API is called.
 *
 * A speech API will happily return HTTP 200 and a flattering score for a file
 * that contains nothing but noise floor, because the verdict is the model's
 * judgement. This measures the audio instead, so silence never reaches a model
 * that can be talked into praising it.
 *
 * Design rules:
 *  - FAIL OPEN. Anything we cannot measure is 'unknown' and the request
 *    proceeds. Only audio positively measured as silent is blocked.
 *  - CONSERVATIVE thresholds, chosen from measurements: digital silence peaks
 *    near -91 dBFS, real synthesised speech peaks near -11 dBFS with frame RMS
 *    around -20 dBFS. The thresholds sit far below any plausible speech and far
 *    above the noise floor, so the decision is not close to the line.
 */

export type SpeechEnergyVerdict = 'silent' | 'borderline' | 'clear' | 'unknown';

export interface SpeechEnergyReport {
  verdict: SpeechEnergyVerdict;
  /** Loudest 20 ms frame, in dBFS. Null when nothing was measurable. */
  peakFrameDbfs: number | null;
  activeMs: number;
  durationMs: number;
}

export const UNKNOWN_REPORT: SpeechEnergyReport = {
  verdict: 'unknown',
  peakFrameDbfs: null,
  activeMs: 0,
  durationMs: 0,
};

function dbfs(rms: number): number | null {
  return rms > 0 ? 20 * Math.log10(rms) : null;
}

/** Classify decoded audio by short-frame RMS energy. */
export function measureSpeechEnergy(pcm: DecodedPcm, cfg: GateConfig): SpeechEnergyReport {
  const frameLen = Math.max(1, Math.round((pcm.sampleRate * cfg.frameMs) / 1000));
  const durationMs = (pcm.samples.length / pcm.sampleRate) * 1000;

  if (pcm.samples.length < frameLen) {
    // Too little audio to measure a frame at all: unknown, not silent.
    return { ...UNKNOWN_REPORT, durationMs };
  }

  let peakRms = 0;
  let activeFrames = 0;
  const activeLinear = Math.pow(10, cfg.activeFrameDbfs / 20);

  for (let s = 0; s + frameLen <= pcm.samples.length; s += frameLen) {
    let acc = 0;
    for (let i = s; i < s + frameLen; i++) acc += pcm.samples[i] * pcm.samples[i];
    const rms = Math.sqrt(acc / frameLen);
    if (rms > peakRms) peakRms = rms;
    if (rms >= activeLinear) activeFrames++;
  }

  const peakFrameDbfs = dbfs(peakRms);
  const activeMs = activeFrames * cfg.frameMs;

  let verdict: SpeechEnergyVerdict;
  if (peakFrameDbfs === null || peakFrameDbfs < cfg.silentPeakFrameDbfs) {
    verdict = 'silent';
  } else if (activeMs < cfg.minActiveMs) {
    verdict = 'borderline';
  } else {
    verdict = 'clear';
  }

  return { verdict, peakFrameDbfs, activeMs, durationMs };
}

/**
 * Measure a client upload. `transcode` converts other containers (webm/mp4/ogg)
 * to PCM WAV; any failure - decode, transcode, or an exception inside either -
 * yields 'unknown', never 'silent'.
 */
export async function analyzeAudioEnergy(
  audio: Buffer,
  cfg: GateConfig,
  transcode?: (b: Buffer) => Promise<Buffer>,
): Promise<SpeechEnergyReport> {
  try {
    let pcm = decodeWav(audio);
    if (!pcm && transcode) pcm = decodeWav(await transcode(audio));
    return pcm ? measureSpeechEnergy(pcm, cfg) : UNKNOWN_REPORT;
  } catch {
    return UNKNOWN_REPORT;
  }
}
