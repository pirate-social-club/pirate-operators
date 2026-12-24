import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createWizardServer } from "../apps/community-wizard/server/http.ts";
import { createWeb2PublishingSetup } from "../apps/community-wizard/server/web2-publishing-setup.ts";
import type { Web2Setup } from "../apps/community-wizard/server/web2-setup.ts";
import { classifyObserveFailure } from "../apps/community-wizard/src/setup/setup-failure.ts";
import { createWeb2WizardClient } from "../apps/community-wizard/src/web2-api.ts";
import {
  CommunityRequestError,
  post as webApiPost,
} from "../apps/web/src/live/api.ts";
import * as web2Launch from "../deploy/linux/web2-launch.ts";
import type { ConfiguredGrantSelection } from "../deploy/linux/web2-operator-inputs.ts";
import {
  createStaleSafeWaitingError,
  isStaleSafeError,
  WEB2_STALE_SAFE_MAX_WAIT_MS,
  WEB2_STALE_SAFE_POLL_INTERVAL_MS,
  WEB2_STALE_SAFE_WAITING_CODE,
} from "../deploy/linux/web2-profile-authority.ts";
import {
  WEB2_SERVICE_STALE_SAFE_MAX_WAIT_MS,
  WEB2_SERVICE_STALE_SAFE_POLL_INTERVAL_MS,
} from "../deploy/linux/web2-service.ts";
import { CommunityError, hashJson } from "../packages/community/common.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";

const JARGON_OR_COUNTDOWN =
  /\b(rpc|moss|docker|safe[\s-]?block|0x[0-9a-f]+|\d+\s*(?:s|sec|seconds|min|minutes))\b/i;

function staleCausedError(code: string, status = 503): CommunityError {
  const error = new CommunityError(code, status);
  error.cause = {
    reason: "safe_block_stale",
    evaluatedAt: 200n,
    safeBlockAgeSeconds: 121n,
  };
  return error;
}

const AMBIGUOUS_NON_STALE_CODES = [
  "install_directory_unavailable",
  "install_safe_view_unavailable",
  "web2_activation_directory_unavailable",
] as const;

async function startWizard(
  t: TestContext,
  web2: Pick<Web2Setup, "snapshot" | "send">,
) {
  const dist = await mkdtemp(join(tmpdir(), "web2-stale-http-"));
  const server = createWizardServer(
    undefined,
    dist,
    { infisical: false, cloudflare: false },
    {
      web2: web2 as Web2Setup,
      authorizeWeb2: async () => {},
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dist, { recursive: true, force: true });
  });
  const address = server.address();
  assert(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const stateRes = await fetch(`${origin}/api/web2/state`);
  assert.equal(stateRes.status, 200);
  const stateBody = (await stateRes.json()) as { csrf: string };
  assert.equal(typeof stateBody.csrf, "string");
  return {
    origin,
    post: async (action: string, payload: unknown) => {
      const res = await fetch(`${origin}/api/web2/${action}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin,
          "x-wizard-token": stateBody.csrf,
        },
        body: JSON.stringify(payload),
      });
      return {
        status: res.status,
        body: (await res.json()) as Record<string, unknown>,
      };
    },
  };
}

test("transient stale safe returns HTTP 503 web2_safe_block_stale instead of 409 and recovers to 200 within unchanged maxSafeBlockAgeSeconds", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "web2-stale-pub-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const fixture = await renewalFixture();
  const { clock, directoryState, chain, draft, config, scope, custodyBindingDigest } =
    fixture;
  assert.equal(chain.maxSafeBlockAgeSeconds, 120n);
  const granted = config("first", clock.now - 30, clock.now + 600);
  const grantBody = {
    schema: "pirate.web2-configured-owner-grant/1" as const,
    scope,
    grant: granted.registrations[0].body.grant,
    admissionReference: "first",
  };
  const selection: ConfiguredGrantSelection = {
    ...grantBody,
    selectionDigest: hashJson(grantBody),
  };
  const publishing = await createWeb2PublishingSetup(dir, {
    hostInstallationId: scope.hostInstallationId,
    now: () => clock.now,
    publisher: {
      selected: async () => ({
        address: scope.publisher,
        custodyBindingDigest,
      }),
      signEnrollment: async () => assert.fail("no enrollment signing"),
    },
    publishing: {
      chain,
      authenticateEnrollment: async (value) => assert.deepEqual(value, draft),
      grants: {
        prepare: async () => selection,
        attach: async () => assert.fail("unexpected attach"),
        reconcile: async () => assert.fail("unexpected reconcile"),
      },
    },
  });

  const wizard = await startWizard(t, {
    snapshot: () => ({ publishing: publishing.snapshot() }) as unknown as ReturnType<Web2Setup["snapshot"]>,
    send: async (action, input) => {
      await publishing.act(action, input as Record<string, unknown>, draft);
      return { publishing: publishing.snapshot() } as unknown as ReturnType<Web2Setup["snapshot"]>;
    },
  });

  // Advance clock past unchanged maxSafeBlockAgeSeconds (120s) while safeTimestamp lags.
  clock.now += 121;
  const roles = { ownerWallet: scope.ownerWallet, rolesReviewed: true };

  const staleReply = await wizard.post("publishing-prepare", roles);
  assert.equal(staleReply.status, 503);
  assert.equal(staleReply.body.code, "web2_safe_block_stale");
  assert.equal(
    staleReply.body.error,
    "Waiting for network confirmation.",
  );

  await assert.rejects(
    () => publishing.act("publishing-prepare", roles, draft),
    (error: unknown) => {
      assert(error instanceof CommunityError);
      assert.equal(error.status, 503);
      assert.equal(error.code, "web2_safe_block_stale");
      assert.equal(
        (error.cause as { reason?: string } | undefined)?.reason,
        "safe_block_stale",
      );
      return true;
    },
  );

  // Once safeTimestamp advances inside unchanged maxSafeBlockAgeSeconds, retry recovers to 200.
  directoryState.safeTimestamp = BigInt(clock.now);
  const recovered = await wizard.post("publishing-prepare", roles);
  assert.equal(recovered.status, 200);
  const view = recovered.body.view as {
    publishing?: { selection?: { selectionDigest?: string } };
  };
  assert.equal(
    view.publishing?.selection?.selectionDigest,
    selection.selectionDigest,
  );
});

test("genuine configuration drift still returns HTTP 409 web2_first_song_configuration_changed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "web2-stale-drift-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const fixture = await renewalFixture();
  const { clock, directoryState, chain, draft, config, scope, custodyBindingDigest } =
    fixture;
  directoryState.safeTimestamp = BigInt(clock.now);
  const granted = config("first", clock.now - 30, clock.now + 600);
  const grantBody = {
    schema: "pirate.web2-configured-owner-grant/1" as const,
    scope,
    grant: granted.registrations[0].body.grant,
    admissionReference: "first",
  };
  const selection: ConfiguredGrantSelection = {
    ...grantBody,
    selectionDigest: hashJson(grantBody),
  };
  const driftedDraft = structuredClone(draft);
  driftedDraft.configuration.app.label = "Drifted community label";

  const publishing = await createWeb2PublishingSetup(dir, {
    hostInstallationId: scope.hostInstallationId,
    now: () => clock.now,
    publisher: {
      selected: async () => ({
        address: scope.publisher,
        custodyBindingDigest,
      }),
      signEnrollment: async () => assert.fail("no enrollment signing"),
    },
    publishing: {
      chain,
      authenticateEnrollment: async () => {},
      grants: {
        prepare: async () => selection,
        attach: async () => assert.fail("unexpected attach"),
        reconcile: async () => assert.fail("unexpected reconcile"),
      },
    },
  });

  await assert.rejects(
    () =>
      publishing.act(
        "publishing-prepare",
        { ownerWallet: scope.ownerWallet, rolesReviewed: true },
        driftedDraft,
      ),
    (error: unknown) => {
      assert(error instanceof CommunityError);
      assert.equal(error.status, 409);
      assert.equal(error.code, "web2_first_song_configuration_changed");
      return true;
    },
  );
});

test("shared 600_000ms stale-safe wait cap and cause-based classifier align across profile-authority, launch, and service", () => {
  assert.equal(WEB2_STALE_SAFE_POLL_INTERVAL_MS, 5_000);
  assert.equal(WEB2_STALE_SAFE_MAX_WAIT_MS, 600_000);
  assert.equal(web2Launch.DEFAULT_STALE_SAFE_POLL_MS, 5_000);
  assert.equal(web2Launch.DEFAULT_STALE_SAFE_MAX_WAIT_MS, 600_000);
  assert.equal(WEB2_SERVICE_STALE_SAFE_POLL_INTERVAL_MS, 5_000);
  assert.equal(WEB2_SERVICE_STALE_SAFE_MAX_WAIT_MS, 600_000);

  assert.equal(isStaleSafeError(new CommunityError("web2_safe_block_stale", 503)), true);
  assert.equal(isStaleSafeError(staleCausedError("install_directory_unavailable")), true);
  for (const code of AMBIGUOUS_NON_STALE_CODES) {
    assert.equal(
      isStaleSafeError(new CommunityError(code, 503)),
      false,
      `non-stale ${code} must not classify as stale-safe`,
    );
  }
});

test("classifyObserveFailure exempts only web2_safe_block_stale and stale-caused 503 while non-stale ambiguous codes exhaust OBSERVE_TEMPORARY_LIMIT on attempt 6", () => {
  for (const key of [
    "install-observe",
    "publishing-reconcile",
    "activation-reconcile",
  ]) {
    const staleErrors = [
      Object.assign(new Error("waiting"), { status: 503, code: "web2_safe_block_stale" }),
      Object.assign(new Error("waiting"), {
        status: 503,
        code: "install_directory_unavailable",
        cause: { reason: "safe_block_stale" },
      }),
      Object.assign(new Error("waiting"), {
        status: 503,
        code: "install_safe_view_unavailable",
        cause: { reason: "safe_block_stale" },
      }),
    ];
    for (const err of staleErrors) {
      let temporaryCount = 0;
      for (let poll = 0; poll < 20; poll++) {
        const result = classifyObserveFailure({
          key,
          error: err,
          temporaryCount,
          temporaryLimit: 5,
        });
        assert.equal(result.tolerate, true, `${key}:${err.code} poll ${poll}`);
        assert.equal(
          result.nextTemporaryCount,
          0,
          `${key}:${err.code} must not burn temporary budget`,
        );
        temporaryCount = result.nextTemporaryCount;
      }
    }
  }

  // Non-503 status with a stale code or cause is never exempted.
  const wrongStatus = classifyObserveFailure({
    key: "install-observe",
    error: Object.assign(new Error("conflict"), {
      status: 409,
      code: "web2_safe_block_stale",
      cause: { reason: "safe_block_stale" },
    }),
    temporaryCount: 0,
    temporaryLimit: 5,
  });
  assert.deepEqual(wrongStatus, { tolerate: false, nextTemporaryCount: 1 });

  // Non-stale ambiguous 503 codes still burn the 5-failure ceiling and trip on attempt 6.
  for (const code of [
    ...AMBIGUOUS_NON_STALE_CODES,
    "web2_installation_readback_unavailable",
  ]) {
    let count = 0;
    for (let i = 1; i <= 5; i++) {
      const res = classifyObserveFailure({
        key: "install-observe",
        error: Object.assign(new Error("unavailable"), { status: 503, code }),
        temporaryCount: count,
        temporaryLimit: 5,
      });
      assert.deepEqual(res, { tolerate: true, nextTemporaryCount: i });
      count = res.nextTemporaryCount;
    }
    const tripped = classifyObserveFailure({
      key: "install-observe",
      error: Object.assign(new Error("unavailable"), { status: 503, code }),
      temporaryCount: count,
      temporaryLimit: 5,
    });
    assert.deepEqual(
      tripped,
      { tolerate: false, nextTemporaryCount: 6 },
      `non-stale ${code} must exhaust OBSERVE_TEMPORARY_LIMIT on attempt 6`,
    );
  }

  // 409 fails immediately.
  const drift = classifyObserveFailure({
    key: "publishing-reconcile",
    error: Object.assign(new Error("drift"), {
      status: 409,
      code: "web2_first_song_configuration_changed",
    }),
    temporaryCount: 0,
    temporaryLimit: 5,
  });
  assert.deepEqual(drift, { tolerate: false, nextTemporaryCount: 1 });
});

test("web2-launch wait loop recovers on transient stale-safe 503 without marking ready early, cancels on AbortSignal, and refuses non-stale 503, revocation, or drift with zero retry", async () => {
  assert.equal(
    typeof web2Launch.waitForFreshWeb2Enrollment,
    "function",
    "web2-launch must export waitForFreshWeb2Enrollment",
  );
  const waitLoop = web2Launch.waitForFreshWeb2Enrollment;

  // 1) Transient stale-safe 503s wait and recover; ready stays false until fresh proof succeeds.
  let clockMs = 1_000;
  let attempts = 0;
  let ready = false;
  const waits: Array<{ attempt: number; code: string; waitMs: number }> = [];
  const transientSequence: CommunityError[] = [
    new CommunityError("web2_safe_block_stale", 503),
    staleCausedError("install_safe_view_unavailable"),
    staleCausedError("install_directory_unavailable"),
    staleCausedError("install_authority_expired_during_read"),
  ];
  const proof = await waitLoop(
    async () => {
      assert.equal(ready, false, "must never mark ready before fresh proof");
      const err = transientSequence[attempts];
      attempts += 1;
      if (err) throw err;
      return { ok: true, safeBlock: "77" };
    },
    {
      pollIntervalMs: 5_000,
      maxWaitMs: 60_000,
      nowMs: () => clockMs,
      sleep: async (ms) => {
        assert.equal(ready, false);
        clockMs += ms;
      },
      onWait: (info) =>
        waits.push({
          attempt: info.attempt,
          code: info.code,
          waitMs: info.waitMs,
        }),
    },
  );
  ready = true;
  assert.deepEqual(proof, { ok: true, safeBlock: "77" });
  assert.equal(attempts, 5);
  assert.equal(waits.length, 4);
  assert.equal(clockMs, 21_000);

  // 2) Bounded wait ceiling stops after maxWaitMs with named waiting state 503 web2_waiting_network_confirmation.
  let boundedClock = 0;
  let boundedAttempts = 0;
  await assert.rejects(
    () =>
      waitLoop(
        async () => {
          boundedAttempts += 1;
          throw new CommunityError("web2_safe_block_stale", 503);
        },
        {
          pollIntervalMs: 5_000,
          maxWaitMs: 15_000,
          nowMs: () => boundedClock,
          sleep: async (ms) => {
            boundedClock += ms;
          },
        },
      ),
    (error: unknown) => {
      assert(error instanceof CommunityError);
      assert.equal(error.status, 503);
      assert.equal(error.code, WEB2_STALE_SAFE_WAITING_CODE);
      assert.deepEqual(error.cause, {
        reason: "safe_block_stale",
        waitedMs: 15_000,
        budgetMs: 15_000,
        lastCode: "web2_safe_block_stale",
      });
      return true;
    },
  );
  assert.equal(boundedClock, 15_000);
  assert.equal(boundedAttempts, 4);

  // 3) AbortSignal cancels cleanly during wait with no further attempts.
  const controller = new AbortController();
  let abortAttempts = 0;
  await assert.rejects(
    () =>
      waitLoop(
        async () => {
          abortAttempts += 1;
          throw new CommunityError("web2_safe_block_stale", 503);
        },
        {
          pollIntervalMs: 5_000,
          maxWaitMs: 60_000,
          signal: controller.signal,
          sleep: async (_ms, signal) => {
            controller.abort(new Error("web2_native_cancelled"));
            assert.equal(signal?.aborted, true);
            throw signal?.reason ?? new Error("aborted");
          },
        },
      ),
    { message: "web2_native_cancelled" },
  );
  assert.equal(abortAttempts, 1);

  // 4) Non-stale 503s, revocation, and config drift fail closed immediately with zero retry.
  for (const terminal of [
    new CommunityError("install_directory_unavailable", 503),
    new CommunityError("install_safe_view_unavailable", 503),
    new CommunityError("web2_activation_directory_unavailable", 503),
    new CommunityError("web2_install_plan_revoked", 403),
    new CommunityError("install_current_authority_changed", 409),
    new CommunityError("install_posts_source_changed", 503),
  ]) {
    let terminalAttempts = 0;
    let terminalSleeps = 0;
    await assert.rejects(
      () =>
        waitLoop(
          async () => {
            terminalAttempts += 1;
            throw terminal;
          },
          {
            pollIntervalMs: 5_000,
            maxWaitMs: 60_000,
            sleep: async () => {
              terminalSleeps += 1;
            },
          },
        ),
      (error: unknown) => error === terminal,
    );
    assert.equal(terminalAttempts, 1, `zero retry for ${terminal.code}`);
    assert.equal(terminalSleeps, 0, `zero sleep for ${terminal.code}`);
  }

  // 5) Real-timer check (no injected sleep): recovers on real delay and cancels on AbortSignal.
  let realAttempts = 0;
  const realProof = await waitLoop(
    async () => {
      realAttempts += 1;
      if (realAttempts < 3) throw new CommunityError("web2_safe_block_stale", 503);
      return { ok: true, mode: "real-timer" };
    },
    {
      pollIntervalMs: 20,
      maxWaitMs: 2_000,
    },
  );
  assert.deepEqual(realProof, { ok: true, mode: "real-timer" });
  assert.equal(realAttempts, 3);

  const realAbort = new AbortController();
  let realAbortAttempts = 0;
  const abortTimer = setTimeout(
    () => realAbort.abort(new Error("web2_native_cancelled")),
    25,
  );
  try {
    await assert.rejects(
      () =>
        waitLoop(
          async () => {
            realAbortAttempts += 1;
            throw new CommunityError("web2_safe_block_stale", 503);
          },
          {
            pollIntervalMs: 500,
            maxWaitMs: 5_000,
            signal: realAbort.signal,
          },
        ),
      { message: "web2_native_cancelled" },
    );
  } finally {
    clearTimeout(abortTimer);
  }
  assert.equal(realAbortAttempts, 1);
});

test("Wizard http.ts -> web2-api.ts and web api.ts discriminate stale-caused errors from non-stale 503 errors", async (t) => {
  let failingError: CommunityError = new CommunityError("web2_safe_block_stale", 503);
  const wizard = await startWizard(t, {
    snapshot: () =>
      ({
        schema: "pirate.web2-wizard-view/1",
        revision: 1,
        phase: "install",
        busy: false,
        recipients: [],
      }) as unknown as ReturnType<Web2Setup["snapshot"]>,
    send: async () => {
      throw failingError;
    },
  });

  const expectedWizard =
    "Waiting for network confirmation.";
  const expectedWeb =
    "Still working. Your song is saved.";
  assert.equal(JARGON_OR_COUNTDOWN.test(expectedWizard), false);
  assert.equal(JARGON_OR_COUNTDOWN.test(expectedWeb), false);

  const client = createWeb2WizardClient((path, init) =>
    fetch(wizard.origin + String(path), {
      ...init,
      headers: {
        ...(init?.headers as Record<string, string> | undefined),
        origin: wizard.origin,
      },
    }),
  );
  const snap = await client.state();

  // 1) Explicit web2_safe_block_stale gets waiting copy and no extra reason field.
  failingError = new CommunityError("web2_safe_block_stale", 503);
  const directStale = await wizard.post("installation-observe", {});
  assert.equal(directStale.status, 503);
  assert.equal(directStale.body.code, "web2_safe_block_stale");
  assert.equal(directStale.body.reason, undefined);
  assert.equal(directStale.body.error, expectedWizard);

  // 2) Stale-caused install_directory_unavailable gets reason:'safe_block_stale' + waiting copy
  //    through http.ts -> web2-api.ts and is tolerated by classifyObserveFailure without counting.
  failingError = staleCausedError("install_directory_unavailable");
  const causedReply = await wizard.post("installation-observe", {});
  assert.equal(causedReply.status, 503);
  assert.equal(causedReply.body.code, "install_directory_unavailable");
  assert.equal(causedReply.body.reason, "safe_block_stale");
  assert.equal(causedReply.body.error, expectedWizard);

  let clientStaleErr: unknown;
  await assert.rejects(
    () => client.send("installation-observe", {}, snap),
    (error: unknown) => {
      clientStaleErr = error;
      assert(error instanceof Error);
      assert.equal((error as { status?: unknown }).status, 503);
      assert.equal((error as { code?: unknown }).code, "install_directory_unavailable");
      assert.equal(error.message, expectedWizard);
      assert.deepEqual(error.cause, { reason: "safe_block_stale" });
      return true;
    },
  );
  assert.deepEqual(
    classifyObserveFailure({
      key: "install-observe",
      error: clientStaleErr,
      temporaryCount: 0,
      temporaryLimit: 5,
    }),
    { tolerate: true, nextTemporaryCount: 0 },
  );

  // 3) Non-stale ambiguous 503 codes get an error message (NOT waiting copy), NO reason:'safe_block_stale',
  //    and burn OBSERVE_TEMPORARY_LIMIT through web2-api.ts.
  for (const code of AMBIGUOUS_NON_STALE_CODES) {
    failingError = new CommunityError(code, 503);
    const nonStaleReply = await wizard.post("installation-observe", {});
    assert.equal(nonStaleReply.status, 503);
    assert.equal(nonStaleReply.body.code, code);
    assert.equal(nonStaleReply.body.reason, undefined);
    assert.notEqual(nonStaleReply.body.error, expectedWizard);

    let clientNonStaleErr: unknown;
    await assert.rejects(
      () => client.send("installation-observe", {}, snap),
      (error: unknown) => {
        clientNonStaleErr = error;
        assert(error instanceof Error);
        assert.equal((error as { status?: unknown }).status, 503);
        assert.equal((error as { code?: unknown }).code, code);
        assert.equal(error.cause, undefined);
        return true;
      },
    );
    assert.deepEqual(
      classifyObserveFailure({
        key: "install-observe",
        error: clientNonStaleErr,
        temporaryCount: 5,
        temporaryLimit: 5,
      }),
      { tolerate: false, nextTemporaryCount: 6 },
    );
  }

  // 4) apps/web/src/live/api.ts returns waiting copy ONLY for web2_safe_block_stale.
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "web2_safe_block_stale" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    await assert.rejects(
      () => webApiPost("/api/release", {}),
      (error: unknown) => {
        assert(error instanceof CommunityRequestError);
        assert.equal(error.status, 503);
        assert.equal(error.code, "web2_safe_block_stale");
        assert.equal(error.message, expectedWeb);
        assert.equal(JARGON_OR_COUNTDOWN.test(error.message), false);
        return true;
      },
    );

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "install_directory_unavailable" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    await assert.rejects(
      () => webApiPost("/api/release", {}),
      (error: unknown) => {
        assert(error instanceof CommunityRequestError);
        assert.equal(error.status, 503);
        assert.equal(error.code, "install_directory_unavailable");
        assert.notEqual(error.message, expectedWeb);
        return true;
      },
    );

    // web2_waiting_network_confirmation also maps to waiting copy in apps/web/src/live/api.ts.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: WEB2_STALE_SAFE_WAITING_CODE }), {
        status: 503,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    await assert.rejects(
      () => webApiPost("/api/release", {}),
      (error: unknown) => {
        assert(error instanceof CommunityRequestError);
        assert.equal(error.status, 503);
        assert.equal(error.code, WEB2_STALE_SAFE_WAITING_CODE);
        assert.equal(error.message, expectedWeb);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("holding safe block age 601-700s for 60s then advancing safeTimestamp recovers on Wizard read and publish wait paths", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "web2-stale-60s-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const fixture = await renewalFixture();
  const { clock, directoryState, chain, draft, config, scope, custodyBindingDigest } =
    fixture;
  // Hold maxSafeBlockAgeSeconds = 600n and advance clock so safe age stays in 601-660s for 60s.
  const chain600 = { ...chain, maxSafeBlockAgeSeconds: 600n };
  const granted = config("first", clock.now - 30, clock.now + 3600);
  const grantBody = {
    schema: "pirate.web2-configured-owner-grant/1" as const,
    scope,
    grant: granted.registrations[0].body.grant,
    admissionReference: "first",
  };
  const selection: ConfiguredGrantSelection = {
    ...grantBody,
    selectionDigest: hashJson(grantBody),
  };
  const publishing = await createWeb2PublishingSetup(dir, {
    hostInstallationId: scope.hostInstallationId,
    now: () => clock.now,
    publisher: {
      selected: async () => ({
        address: scope.publisher,
        custodyBindingDigest,
      }),
      signEnrollment: async () => assert.fail("no enrollment signing"),
    },
    publishing: {
      chain: chain600,
      authenticateEnrollment: async (value) => assert.deepEqual(value, draft),
      grants: {
        prepare: async () => selection,
        attach: async () => assert.fail("unexpected attach"),
        reconcile: async () => assert.fail("unexpected reconcile"),
      },
    },
  });

  const wizard = await startWizard(t, {
    snapshot: () =>
      ({
        schema: "pirate.web2-wizard-view/1",
        revision: 1,
        phase: "publishing",
        busy: false,
        recipients: [],
        publishing: publishing.snapshot(),
      }) as unknown as ReturnType<Web2Setup["snapshot"]>,
    send: async (action, input) => {
      const { revision: _revision, ...rest } = input as Record<string, unknown>;
      await publishing.act(action, rest, draft);
      return {
        schema: "pirate.web2-wizard-view/1",
        revision: 2,
        phase: "publishing",
        busy: false,
        recipients: [],
        publishing: publishing.snapshot(),
      } as unknown as ReturnType<Web2Setup["snapshot"]>;
    },
  });
  const client = createWeb2WizardClient((path, init) =>
    fetch(wizard.origin + String(path), {
      ...init,
      headers: {
        ...(init?.headers as Record<string, string> | undefined),
        origin: wizard.origin,
      },
    }),
  );
  const snap = await client.state();

  // 1) Wizard read path: 12 polls over 60s (safe age 601s..656s) tolerated without burning temporaryCount.
  const safeBase = Number(directoryState.safeTimestamp);
  clock.now = safeBase + 601;
  const roles = { ownerWallet: scope.ownerWallet, rolesReviewed: true };
  let temporaryCount = 0;
  for (let i = 0; i < 12; i++) {
    let observedErr: unknown;
    await assert.rejects(
      () => client.send("publishing-prepare", roles, snap),
      (err: unknown) => {
        observedErr = err;
        assert(err instanceof Error);
        assert.equal((err as { status?: unknown }).status, 503);
        assert.equal((err as { code?: unknown }).code, "web2_safe_block_stale");
        return true;
      },
    );
    const classified = classifyObserveFailure({
      key: "publishing-reconcile",
      error: observedErr,
      temporaryCount,
      temporaryLimit: 5,
    });
    assert.deepEqual(classified, { tolerate: true, nextTemporaryCount: 0 });
    temporaryCount = classified.nextTemporaryCount;
    clock.now += 5;
  }
  // Advance safeTimestamp to fresh -> Wizard read recovers to 200.
  directoryState.safeTimestamp = BigInt(clock.now);
  const recoveredSnap = await client.send("publishing-prepare", roles, snap);
  assert.equal(recoveredSnap.available, true);

  // 2) Publish path (waitForFreshWeb2Enrollment): hold age 601-660s for 60s at 5s virtual polls, then recover.
  let virtualClockMs = 0;
  let safeTs = 1_000;
  let nowSec = safeTs + 601;
  let publishAttempts = 0;
  const publishProof = await web2Launch.waitForFreshWeb2Enrollment(
    async () => {
      publishAttempts++;
      if (nowSec - safeTs > 600) {
        throw staleCausedError("install_safe_view_unavailable");
      }
      return { ok: true, safeTs };
    },
    {
      pollIntervalMs: WEB2_STALE_SAFE_POLL_INTERVAL_MS,
      maxWaitMs: WEB2_STALE_SAFE_MAX_WAIT_MS,
      nowMs: () => virtualClockMs,
      sleep: async (ms) => {
        virtualClockMs += ms;
        nowSec += Math.floor(ms / 1_000);
        if (virtualClockMs >= 60_000) {
          safeTs = nowSec;
        }
      },
    },
  );
  assert.deepEqual(publishProof, { ok: true, safeTs: nowSec });
  assert.equal(virtualClockMs, 60_000);
  assert.equal(publishAttempts, 13);
});

test("stale beyond full 600_000ms wait budget ends in named 503 web2_waiting_network_confirmation and resumes cleanly once fresh", async (t) => {
  // 1) Exhaust full 600_000ms wait budget on publish path.
  let virtualClockMs = 0;
  let exhaustedErr: unknown;
  await assert.rejects(
    () =>
      web2Launch.waitForFreshWeb2Enrollment(
        async () => {
          throw staleCausedError("install_directory_unavailable");
        },
        {
          nowMs: () => virtualClockMs,
          sleep: async (ms) => {
            virtualClockMs += ms;
          },
        },
      ),
    (error: unknown) => {
      exhaustedErr = error;
      assert(error instanceof CommunityError);
      assert.equal(error.status, 503);
      assert.equal(error.code, WEB2_STALE_SAFE_WAITING_CODE);
      assert.deepEqual(error.cause, {
        reason: "safe_block_stale",
        waitedMs: 600_000,
        budgetMs: 600_000,
        lastCode: "install_directory_unavailable",
      });
      return true;
    },
  );
  assert.equal(virtualClockMs, 600_000);
  assert.equal(isStaleSafeError(exhaustedErr), true);

  // 2) Named waiting error flows through http.ts -> web2-api.ts -> classifyObserveFailure with NO failure.
  const wizard = await startWizard(t, {
    snapshot: () =>
      ({
        schema: "pirate.web2-wizard-view/1",
        revision: 1,
        phase: "install",
        busy: false,
        recipients: [],
      }) as unknown as ReturnType<Web2Setup["snapshot"]>,
    send: async () => {
      throw createStaleSafeWaitingError({
        waitedMs: 600_000,
        budgetMs: 600_000,
        lastCode: "install_directory_unavailable",
      });
    },
  });
  const client = createWeb2WizardClient((path, init) =>
    fetch(wizard.origin + String(path), {
      ...init,
      headers: {
        ...(init?.headers as Record<string, string> | undefined),
        origin: wizard.origin,
      },
    }),
  );
  const snap = await client.state();
  const rawReply = await wizard.post("installation-observe", {});
  assert.equal(rawReply.status, 503);
  assert.equal(rawReply.body.code, WEB2_STALE_SAFE_WAITING_CODE);
  assert.equal(rawReply.body.reason, "safe_block_stale");
  assert.equal(
    rawReply.body.error,
    "Waiting for network confirmation.",
  );

  let clientWaitingErr: unknown;
  await assert.rejects(
    () => client.send("installation-observe", {}, snap),
    (error: unknown) => {
      clientWaitingErr = error;
      assert(error instanceof Error);
      assert.equal((error as { status?: unknown }).status, 503);
      assert.equal((error as { code?: unknown }).code, WEB2_STALE_SAFE_WAITING_CODE);
      assert.deepEqual(error.cause, { reason: "safe_block_stale" });
      return true;
    },
  );
  assert.deepEqual(
    classifyObserveFailure({
      key: "install-observe",
      error: clientWaitingErr,
      temporaryCount: 0,
      temporaryLimit: 5,
    }),
    { tolerate: true, nextTemporaryCount: 0 },
  );

  // 3) Next attempt once safe advances recovers immediately on attempt 1.
  let resumedAttempts = 0;
  const resumed = await web2Launch.waitForFreshWeb2Enrollment(async () => {
    resumedAttempts++;
    return { resumed: true };
  });
  assert.deepEqual(resumed, { resumed: true });
  assert.equal(resumedAttempts, 1);
});

// Ways this can fail: the wait still ends after ten minutes and stops an app that
// works; it goes on for an app that has ended or a launch that was cancelled; or
// it takes a real refusal for a slow chain.
test("a slow chain never stops an app that already serves", async () => {
  let clockMs = 0;
  const stale = new CommunityError("web2_safe_block_stale", 503),
    running = new Promise<never>(() => {}),
    clock = {
      pollIntervalMs: 5_000,
      nowMs: () => clockMs,
      sleep: async (ms: number, signal?: AbortSignal) => {
        clockMs += ms;
        signal?.throwIfAborted();
      },
    };
  const day = 24 * 3_600_000;
  assert.equal(
    await web2Launch.waitBesideWeb2App(async () => {
      if (clockMs < day) throw stale;
      return "fresh";
    }, running, clock),
    "fresh",
  );
  assert.equal(clockMs, day);

  let end!: () => void;
  const ended = new Promise<void>((done) => { end = done; });
  let asked = 0;
  await assert.rejects(
    web2Launch.waitBesideWeb2App(async () => {
      if (++asked === 3) end();
      throw stale;
    }, ended, { ...clock, sleep: async (ms, signal) => {
      await new Promise((done) => setImmediate(done));
      await clock.sleep(ms, signal);
    } }),
    { message: "unexpected_web2_native_exit" },
  );
  assert.equal(asked, 3);

  const launch = new AbortController();
  launch.abort(new Error("web2_native_cancelled"));
  await assert.rejects(
    web2Launch.waitBesideWeb2App(async () => "fresh", running, { ...clock, signal: launch.signal }),
    { message: "web2_native_cancelled" },
  );
  const refusal = new CommunityError("install_directory_unavailable", 503);
  await assert.rejects(
    web2Launch.waitBesideWeb2App(async () => { throw refusal; }, running, clock),
    (error: unknown) => error === refusal,
  );
});

test("startup waits for a lost first activation, but not for one that failed or was replaced", async () => {
  const start = async (code: string) => {
    let attempts = 0;
    const result = web2Launch.waitForFreshWeb2Enrollment(async () => {
      if (++attempts < 3) throw new CommunityError(code, 503);
      return "started";
    }, { pollIntervalMs: 5_000, maxWaitMs: 60_000, nowMs: () => 0, sleep: async () => {} });
    return { result: await result.catch((error: CommunityError) => error.code), attempts };
  };
  assert.deepEqual(await start("web2_activation_transaction_pending"), { result: "started", attempts: 3 });
  for (const code of ["web2_activation_receipt_mismatch", "install_chain_reorganized"])
    assert.deepEqual(await start(code), { result: code, attempts: 1 });
});
