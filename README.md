# voice-ai-speech-gate

A small TypeScript package that answers two questions a speech API route has to answer anyway:

1. **Is there real speech in this recording?** Measure the audio before paying for a
   transcription, so a file that contains nothing is never sent to a model that can be
   talked into praising it.
2. **Should this attempt count against the user's daily allowance?** Count it only when a
   provider call is actually about to happen, and give it back when the provider produced
   no result.

## The problem this solves

A speech API will return HTTP 200 and a flattering score for a recording that contains
nothing but noise floor: the "no speech" verdict is the model's own judgement. Production
measured exactly that - a silent file came back with a score of 95 and the prompt text as
"what you said". Nothing in the code checked the audio.

The same problem shows up in billing. If a route counts an attempt against a daily cap
before it has checked the audio, a learner spends their day on a file that was never sent
anywhere. And if the provider times out, the attempt was counted but produced nothing - the
user paid for a failure.

## How it works

```
runSpeechGate({ userId, audio, metered }, provider, deps)
```

Fixed order, and the order is the point:

1. **Measure.** Decode the WAV (or hand it to a supplied transcoder), split it into
   20 ms frames, compute each frame's RMS, take the loudest frame.
   - loudest frame below `-50 dBFS` → `silent` → the call is skipped and nothing is counted;
   - at or above the silence line but under `150 ms` of active audio → `borderline`;
   - enough active audio → `clear`.
2. **Check the cap.** Only reached if the gate did not skip. Refused here means no
   provider call and nothing counted.
3. **Count, then call.** One unit is reserved immediately before the provider call.
4. **Refund on failure.** If the provider produced no result (timeout, network failure,
   non-2xx), the unit is given back. If the provider answered, the unit is not given back -
   the provider billed for the audio it processed, whatever it made of it.

When the provider answers "success, nothing recognised", the audio decides what that was:
speech-level energy means the speaker said something that was not the target
(`possible_mismatch`); measured silence means there was nothing to recognise
(`no_speech`); audio we could not read keeps the provider's verdict.

## The hard parts it handles

- **Fail open.** Anything that cannot be decoded is `unknown` and the request proceeds.
  Only audio positively measured as silent is blocked. A decoder failure is our problem,
  not evidence about the speaker.
- **Thresholds are measurements, not guesses.** Digital silence peaks near -91 dBFS;
  synthesised speech peaks near -11 dBFS with frame RMS around -20 dBFS. The two lines sit
  far below any plausible speech and far above the noise floor.
- **The silent guard can fail.** A test feeds it -48 dBFS and requires it *not* to say
  silent. A guard that cannot fail is a constant.
- **A refund cannot create allowance out of nothing**, and a refund failure never replaces
  the error the caller is about to report.
- **The refund goes back to the day the unit was charged on**, not to the day the failure
  happens on: `reserve()` reports the dayKey it used and `refund()` takes it. A call that
  runs past midnight refunds the day it spent, not the new one.
- **A refund is never claimed for a unit that was never taken.** The fail-open path grants
  a call without counting, so `reserve()` reports `counted: false` and nothing is handed
  back. Both of these were wrong in the first version and are now proven by tests that
  were red before the fix.
- **Day rollover** is behind an injected clock, so the boundary is testable rather than
  assumed.
- **The cap fails closed by default** - a counter you cannot read is a counter you cannot
  enforce - with an explicit `SPEECH_GATE_QUOTA_FAIL_OPEN` switch for the opposite choice.
  Both paths are tested.
- **Streaming WAV headers** that claim a data size of `0` or `0xFFFFFFFF` are decoded from
  the actual buffer; odd-sized RIFF chunks are skipped with their pad byte; 8-bit audio is
  read as unsigned.
- **Config is validated, not trusted.** An out-of-range env value keeps the default and
  warns instead of throwing at import time; an impossible pair of thresholds
  (`active` below `silent`) is refused.

## Layout

```
src/config.ts   env config + measured defaults
src/wav.ts      RIFF/WAVE decoder (PCM 8/16/24/32-bit, 32-bit float) to mono floats
src/energy.ts   frame-RMS classification
src/quota.ts    storage interface + in-memory implementation, daily cap with refund
src/gate.ts     the decision: gate, cap, count, call, refund, cite-the-audio outcome
src/index.ts    public exports
tests/          fixtures built in code (no recordings shipped), one file per module
```

Storage is behind an interface; the in-memory implementation is for tests and
single-process runs. Bring your own Redis or Postgres by implementing four methods.
No cloud dependency. No audio files in the repo - every fixture is generated in code.

## Running it

```bash
node --test            # the suite runs on node's built-in runner. No install, nothing to build.
```

The type check is a separate check that does need an install — `npm ci` then `npm run typecheck` — and that is
said here rather than implied. The source and the tests import each other by `.ts` paths, because node strips
types but does not rewrite a `.js` specifier; `tsconfig.json` carries `allowImportingTsExtensions` so the same
tree still type-checks when you do install. This is the choice that makes "tests green from a clean clone
without install" true for a TypeScript repo; the alternative was a dev dependency in the clean clone, which is
not the same thing.

Example:

```ts
import { loadConfig, DailyCap, InMemoryQuotaStore, runSpeechGate } from './src/index.ts';

const { config } = loadConfig();
const cap = new DailyCap(new InMemoryQuotaStore(), {
  limit: config.dailyCap,
  clock: { dayKey: () => new Date().toISOString().slice(0, 10) },
});

const decision = await runSpeechGate(
  { userId: 'subject-1', audio: uploadedBytes },
  { recognize: async ({ audio }) => callYourProvider(audio) },
  { config, cap },
);

if (decision.outcome === 'skipped_by_gate') {
  // no speech energy: no provider was called, no allowance was spent
}
```

Options live in `.env.example`; every value has a default and is validated.

## Test results

Run from a clean clone with no install, 2026-12-04:

```
$ node --test
ℹ tests 48
ℹ suites 9
ℹ pass 48
ℹ fail 0
```

The earlier run on 2026-12-03 was 48 passed too, but it needed `npm ci` first — that is the difference this
commit closes. Nothing was deleted to make the count green: the same 130 assertions, mapped to node's own
assertion functions, each mapping keeping the decision the test makes.

The tests cover: decoding every supported bit depth plus the malformed cases, each verdict
including the one where the guard must not fire, the counting order, the refund, the
day rollover, the cap refusing before any call, the fail-open and fail-closed paths,
the nothing-recognised mapping, and env validation.

## Scope

This package decides *whether to call* and *what to count*. It does not decide who is on a
metered plan - that is the caller's subscription model, and it is supplied as `metered`.
It is not a transcription engine, and it is not a rate limiter.

MIT licensed.
