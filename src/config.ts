/**
 * Runtime configuration. Every value that can vary is a variable; the defaults
 * are the measured values, not guesses (see README, "The hard parts").
 *
 * A missing or invalid environment value falls back to the default instead of
 * throwing at import time - a mis-set env var should not take a service down.
 * The caller sees what happened through `warnings`.
 */

export interface GateConfig {
  frameMs: number;
  silentPeakFrameDbfs: number;
  activeFrameDbfs: number;
  minActiveMs: number;
}

export interface RunConfig extends GateConfig {
  dailyCap: number;
  quotaFailOpen: boolean;
}

export const DEFAULTS: RunConfig = {
  frameMs: 20,
  silentPeakFrameDbfs: -50,
  activeFrameDbfs: -45,
  minActiveMs: 150,
  dailyCap: 20,
  quotaFailOpen: false,
};

type NumericKey = 'frameMs' | 'silentPeakFrameDbfs' | 'activeFrameDbfs' | 'minActiveMs' | 'dailyCap';

export interface LoadedConfig {
  config: RunConfig;
  warnings: string[];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): LoadedConfig {
  const cfg = { ...DEFAULTS };
  const warnings: string[] = [];

  const num = (envName: string, key: NumericKey, min: number, max: number): void => {
    const raw = env[envName];
    if (raw === undefined || raw === '') return;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min || n > max) {
      warnings.push(`${envName} out of range (${min}..${max}), keeping default ${cfg[key]}`);
      return;
    }
    cfg[key] = n;
  };

  num('SPEECH_GATE_FRAME_MS', 'frameMs', 5, 200);
  num('SPEECH_GATE_SILENT_PEAK_DBFS', 'silentPeakFrameDbfs', -120, 0);
  num('SPEECH_GATE_ACTIVE_FRAME_DBFS', 'activeFrameDbfs', -120, 0);
  num('SPEECH_GATE_MIN_ACTIVE_MS', 'minActiveMs', 20, 60000);
  num('FREE_TIER_DAILY_CAP', 'dailyCap', 1, 10000);

  const flag = (env.SPEECH_GATE_QUOTA_FAIL_OPEN ?? '').toLowerCase();
  if (flag === 'true' || flag === '1') cfg.quotaFailOpen = true;

  // The active threshold must sit above the silence threshold, otherwise every
  // frame would count as active and nothing could ever be called silent.
  if (cfg.activeFrameDbfs < cfg.silentPeakFrameDbfs) {
    warnings.push(`activeFrameDbfs (${cfg.activeFrameDbfs}) must be >= silentPeakFrameDbfs (${cfg.silentPeakFrameDbfs}), using defaults for the energy thresholds`);
    cfg.frameMs = DEFAULTS.frameMs;
    cfg.silentPeakFrameDbfs = DEFAULTS.silentPeakFrameDbfs;
    cfg.activeFrameDbfs = DEFAULTS.activeFrameDbfs;
    cfg.minActiveMs = DEFAULTS.minActiveMs;
  }

  return { config: cfg, warnings };
}
