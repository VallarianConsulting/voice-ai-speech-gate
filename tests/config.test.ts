import { describe, it } from 'node:test';
import assert from 'node:assert';
import { DEFAULTS, loadConfig } from '../src/config.ts';

describe('loadConfig', () => {
  it('uses the measured defaults when nothing is set', () => {
    const r = loadConfig({});
    assert.deepStrictEqual(r.config, DEFAULTS);
    assert.deepStrictEqual(r.warnings, []);
  });

  it('honours valid values', () => {
    const r = loadConfig({ FREE_TIER_DAILY_CAP: '5', SPEECH_GATE_MIN_ACTIVE_MS: '300' });
    assert.strictEqual(r.config.dailyCap, 5);
    assert.strictEqual(r.config.minActiveMs, 300);
    assert.deepStrictEqual(r.warnings, []);
  });

  it('keeps the default and warns on an out-of-range value instead of throwing at import time', () => {
    const r = loadConfig({ FREE_TIER_DAILY_CAP: '0', SPEECH_GATE_FRAME_MS: 'abc' });
    assert.strictEqual(r.config.dailyCap, DEFAULTS.dailyCap);
    assert.strictEqual(r.config.frameMs, DEFAULTS.frameMs);
    assert.strictEqual(r.warnings.length, 2);
  });

  it('ignores an empty value', () => {
    const r = loadConfig({ SPEECH_GATE_ACTIVE_FRAME_DBFS: '' });
    assert.strictEqual(r.config.activeFrameDbfs, DEFAULTS.activeFrameDbfs);
    assert.deepStrictEqual(r.warnings, []);
  });

  it('refuses an impossible pair of thresholds: active must sit above silent', () => {
    const r = loadConfig({ SPEECH_GATE_SILENT_PEAK_DBFS: '-30', SPEECH_GATE_ACTIVE_FRAME_DBFS: '-40' });
    assert.strictEqual(r.config.silentPeakFrameDbfs, DEFAULTS.silentPeakFrameDbfs);
    assert.strictEqual(r.warnings.some((w) => w.includes('must be >=')), true);
  });

  it('reads the fail-open switch', () => {
    assert.strictEqual(loadConfig({}).config.quotaFailOpen, false);
    assert.strictEqual(loadConfig({ SPEECH_GATE_QUOTA_FAIL_OPEN: 'true' }).config.quotaFailOpen, true);
    assert.strictEqual(loadConfig({ SPEECH_GATE_QUOTA_FAIL_OPEN: 'maybe' }).config.quotaFailOpen, false);
  });
});
