import test from "node:test";
import assert from "node:assert/strict";
import {
  createSignInAttemptGuard,
  SignInCancelledByUser,
} from "../src/live/sign-in-attempt.ts";

test("late-resolving signer promise from a cancelled or superseded attempt never triggers verify", async () => {
  const guard = createSignInAttemptGuard();
  const verified: string[] = [];

  let resolveAttempt1!: (sig: string) => void;
  const attempt1Task = new Promise<string>((r) => {
    resolveAttempt1 = r;
  });

  const attempt1 = guard.start();
  const run1 = (async () => {
    const sig = await guard.awaitActive(attempt1, attempt1Task);
    if (!guard.isActive(attempt1)) return;
    verified.push(`challenge-1:${sig}`);
  })();

  // Start attempt 2 while attempt 1's signer promise is still pending.
  let resolveAttempt2!: (sig: string) => void;
  const attempt2Task = new Promise<string>((r) => {
    resolveAttempt2 = r;
  });
  const attempt2 = guard.start();
  const run2 = (async () => {
    const sig = await guard.awaitActive(attempt2, attempt2Task);
    if (!guard.isActive(attempt2)) return;
    verified.push(`challenge-2:${sig}`);
  })();

  await assert.rejects(run1, SignInCancelledByUser);

  // Resolve attempt 1 late while attempt 2 is active: must emit zero verify calls.
  resolveAttempt1("0xstale");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(verified, []);

  // Resolve attempt 2: only attempt 2 verifies.
  resolveAttempt2("0xfresh");
  await run2;
  assert.deepEqual(verified, ["challenge-2:0xfresh"]);
});

test("cancel() during pending sign-in rejects immediately and suppresses late resolution", async () => {
  const guard = createSignInAttemptGuard();
  const verified: string[] = [];

  let resolveLate!: (sig: string) => void;
  const pending = new Promise<string>((r) => {
    resolveLate = r;
  });

  const attempt = guard.start();
  const flow = (async () => {
    const sig = await guard.awaitActive(attempt, pending);
    if (!guard.isActive(attempt)) return;
    verified.push(sig);
  })();

  guard.cancel();
  await assert.rejects(flow, SignInCancelledByUser);

  resolveLate("0xlate");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(verified, []);
});

test("signal(attempt) aborts on cancel or superseding start and is already aborted for stale attempts", () => {
  const guard = createSignInAttemptGuard();
  const attempt1 = guard.start();
  const signal1 = guard.signal(attempt1);
  assert.equal(signal1.aborted, false);

  const attempt2 = guard.start();
  assert.equal(signal1.aborted, true);
  assert.equal(guard.signal(attempt1).aborted, true);

  const signal2 = guard.signal(attempt2);
  assert.equal(signal2.aborted, false);
  guard.cancel();
  assert.equal(signal2.aborted, true);
  assert.equal(guard.signal(attempt2).aborted, true);
});
