export { decodeWav } from './wav.js';
export type { DecodedPcm, WavFormat } from './wav.js';

export { analyzeAudioEnergy, measureSpeechEnergy, UNKNOWN_REPORT } from './energy.js';
export type { SpeechEnergyReport, SpeechEnergyVerdict } from './energy.js';

export { DailyCap, InMemoryQuotaStore, QuotaExceededError } from './quota.js';
export type { DayKeyed, DailyQuotaStore } from './quota.js';

export { emptyResultOutcome, isNothingRecognized, runSpeechGate } from './gate.js';
export type { GateDecision, GateDeps, GateInput, GateOutcome, ProviderResult, RecognitionTarget, SpeechProvider } from './gate.js';

export { DEFAULTS, loadConfig } from './config.js';
export type { GateConfig, LoadedConfig, RunConfig } from './config.js';
