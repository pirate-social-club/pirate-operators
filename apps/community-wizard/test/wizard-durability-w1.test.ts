import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  encodeAbiParameters,
  encodeEventTopics,
  keccak256,
  stringToHex,
  TransactionReceiptNotFoundError,
  TransactionNotFoundError,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import {
  canonical,
  CommunityError,
  hashJson,
  hashText,
} from "../../../packages/community/common.ts";
import { KeyServiceRefused } from "../../../deploy/linux/key-service-refusal.ts";
import { preparePin } from "../../../packages/community/ipfs.ts";
import {
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../../../packages/community/owner-policy.ts";
import { directoryInstanceId } from "../../../packages/community/shared-identity.ts";
import {
  directoryV3Abi,
  directoryV3Build,
  web2ProfileDocument,
} from "../../../packages/community/web2-directory.ts";
import { directoryV3Runtime } from "../../../packages/community/generated/directory-v3.ts";
import { linuxWeb2DraftFrom } from "../../../packages/community-setup/linux-web2-profile.ts";
import { danceVerdictsAbi } from "../../../packages/dance-chain/v2/abi.ts";
import { danceSourceHash } from "../../../packages/dance-chain/v2/wire.ts";
import { danceOperation } from "../../../packages/dance-chain/v2/wire-shapes.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../../../packages/dance/contracts.ts";
import { digest } from "../../../packages/protocol/index.ts";
import type { Web2PrivatePracticePolicySelection } from "../../../deploy/linux/web2-private-practice-release.ts";
import { createWizardServer } from "../server/http.ts";
import { createWeb2ActivationSetup } from "../server/web2-activation-setup.ts";
import { resendActivationTransaction } from "../server/web2-activation-transaction.ts";
import type { Web2Setup } from "../server/web2-setup.ts";
import {
  ACTIVATION_OBSERVE_MS,
  ACTIVATION_SAFE_BLOCK_BUDGET_MS,
  classifyObserveFailure,
  isActivationPendingError,
  isWeb2SessionEnded,
  isWeb2TransportError,
  Web2TransportError,
  safeErrorCode,
  stoppedFailureFromError,
  stoppedStatusPresentation,
} from "../src/setup/setup-failure.ts";
import { createWeb2WizardClient } from "../src/web2-api.ts";

test("activation waits through pending reads and only retries a missing transaction", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "activation-pending-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const raw = "0x021234" as const;
  const hash = keccak256(raw);
  const file = join(dir, "web2-activation-transaction.json");
  const attempts: string[] = [];
  let state = "pending";
  const client = {
    async getTransaction() {
      if (state === "missing") throw new TransactionNotFoundError({ hash });
      if (state === "unavailable") throw new Error("reader unavailable");
      return { blockHash: state === "pending" ? null : state === "early" ? "0x" + "f".repeat(64) : hash };
    },
    async sendRawTransaction({ serializedTransaction }: { serializedTransaction: string }) {
      attempts.push(serializedTransaction);
      throw new Error("reply lost");
    },
  } as unknown as PublicClient;
  const retry = () => resendActivationTransaction(dir, client, hash);
  assert.equal(await retry(), false);
  await writeFile(file, JSON.stringify({ schema: "pirate.web2-activation-transaction/1", raw }), { mode: 0o600 });
  for (let i = 0; i < 7; i++) assert.equal(await retry(), "waiting");
  state = "early";
  assert.equal(await retry(), "waiting");
  state = "unavailable";
  assert.equal(await retry(), "waiting");
  state = "missing";
  assert.equal(await retry(), "sent");
  state = "included";
  assert.equal(await retry(), false);
  assert.deepEqual(attempts, [raw]);
});

test("stopped-screen failure helpers preserve safe error codes and withhold unsafe internals", () => {
  const codedRunnerError = Object.assign(
    new Error(
      "The retained original installation plan is missing for private-practice activation. Reconcile installation status before retrying.",
    ),
    {
      status: 409,
      code: "web2_private_practice_activation_plan_missing",
    },
  );
  const stopped = stoppedFailureFromError(codedRunnerError);
  assert.deepEqual(stopped, {
    kind: "stopped",
    message:
      "The retained original installation plan is missing for private-practice activation. Reconcile installation status before retrying.",
    code: "web2_private_practice_activation_plan_missing",
    detail:
      "The retained original installation plan is missing for private-practice activation. Reconcile installation status before retrying.",
  });
  assert.deepEqual(
    stoppedStatusPresentation({ detail: stopped.detail, code: stopped.code }),
    {
      title: "Setup stopped",
      line: "Your progress is saved.",
      detail: stopped.detail,
      code: "web2_private_practice_activation_plan_missing",
    },
  );

  // Raw non-runner exceptions never leak raw messages or unsafe codes onto StatusPage.
  const leaked = Object.assign(
    new Error("provider secret sk_live_fixture_000\n    at internal.ts:42"),
    { code: "ERR_ASSERTION" },
  );
  const sanitized = stoppedFailureFromError(leaked);
  assert.equal(sanitized.code, undefined);
  assert.equal(sanitized.detail, undefined);
  assert.deepEqual(
    stoppedStatusPresentation({
      detail: "line1\nline2",
      code: "Not A Code!",
    }),
    {
      title: "Setup stopped",
      line: "Your progress is saved.",
    },
  );
  assert.equal(safeErrorCode("web2_activation_safe_block_pending"), "web2_activation_safe_block_pending");
  assert.equal(safeErrorCode("ERR_ASSERTION"), undefined);
  assert.equal(safeErrorCode("a"), undefined);
  assert.equal(safeErrorCode("has space"), undefined);
});

test("safe_block_pending observation policy polls across >15s and 12-15m window without tripping temporary limit", () => {
  assert.equal(ACTIVATION_OBSERVE_MS, 5000);
  assert.ok(
    ACTIVATION_SAFE_BLOCK_BUDGET_MS >= 12 * 60 * 1000 &&
      ACTIVATION_SAFE_BLOCK_BUDGET_MS <= 15 * 60 * 1000,
    "safe-block observation budget must cover MegaETH's 6-7 minute lag with headroom",
  );

  // Over 100 consecutive safe_block_pending / transaction_pending polls (>8 minutes at 5s)
  // never exhaust OBSERVE_TEMPORARY_LIMIT = 5.
  let temporaryCount = 0;
  for (let poll = 0; poll < 100; poll++) {
    const err = Object.assign(new Error("waiting"), {
      status: 503,
      code:
        poll < 5
          ? "web2_activation_transaction_pending"
          : "web2_activation_safe_block_pending",
    });
    assert.equal(isActivationPendingError(err), true);
    const decision = classifyObserveFailure({
      key: "activation-reconcile",
      error: err,
      temporaryCount,
      temporaryLimit: 5,
    });
    assert.equal(decision.tolerate, true, `poll ${poll} must keep polling`);
    assert.equal(decision.nextTemporaryCount, 0);
    temporaryCount = decision.nextTemporaryCount;
  }

  // Non-pending 503 errors still exhaust OBSERVE_TEMPORARY_LIMIT = 5.
  for (let i = 1; i <= 5; i++) {
    const d = classifyObserveFailure({
      key: "activation-reconcile",
      error: Object.assign(new Error("rpc down"), {
        status: 503,
        code: "web2_activation_directory_unavailable",
      }),
      temporaryCount,
      temporaryLimit: 5,
    });
    assert.equal(d.tolerate, true);
    assert.equal(d.nextTemporaryCount, i);
    temporaryCount = d.nextTemporaryCount;
  }
  const sixth = classifyObserveFailure({
    key: "activation-reconcile",
    error: Object.assign(new Error("rpc down"), {
      status: 503,
      code: "web2_activation_directory_unavailable",
    }),
    temporaryCount,
    temporaryLimit: 5,
  });
  assert.equal(sixth.tolerate, false);

  // Hard 409 failures stop immediately (never tolerated as temporary).
  const reverted = classifyObserveFailure({
    key: "activation-reconcile",
    error: Object.assign(new Error("reverted"), {
      status: 409,
      code: "web2_activation_transaction_reverted",
    }),
    temporaryCount: 0,
    temporaryLimit: 5,
  });
  assert.equal(reverted.tolerate, false);
});

test("Web2TransportError is tolerated only for audited read-only observations, refused for activation-reconcile and generic errors", async () => {
  // Audited read-only keys ("register-host", "install-observe") tolerate Web2TransportError within temporaryLimit (1..5), stop on 6th.
  for (const key of ["register-host", "install-observe"] as const) {
    let count = 0;
    for (let i = 1; i <= 5; i++) {
      const err = new Web2TransportError("The reply is unknown.");
      assert.equal(isWeb2TransportError(err), true);
      const d = classifyObserveFailure({ key, error: err, temporaryCount: count, temporaryLimit: 5 });
      assert.equal(d.tolerate, true, `${key} attempt ${i}`);
      assert.equal(d.nextTemporaryCount, i);
      count = d.nextTemporaryCount;
    }
    const sixth = classifyObserveFailure({
      key,
      error: new Web2TransportError("The reply is unknown."),
      temporaryCount: count,
      temporaryLimit: 5,
    });
    assert.equal(sixth.tolerate, false, `${key} 6th must stop`);
    assert.equal(sixth.nextTemporaryCount, 6);
  }

  // Side-effecting reconcile keys refuse Web2TransportError immediately while preserving 503 tolerance.
  for (const key of ["activation-reconcile", "register-confirm", "topup-confirm"] as const) {
    const refused = classifyObserveFailure({
      key,
      error: new Web2TransportError("The reply is unknown."),
      temporaryCount: 0,
      temporaryLimit: 5,
    });
    assert.equal(refused.tolerate, false, `${key} must refuse transport retry`);
    const existing503 = classifyObserveFailure({
      key,
      error: Object.assign(new Error("rpc down"), { status: 503, code: "web2_activation_directory_unavailable" }),
      temporaryCount: 0,
      temporaryLimit: 5,
    });
    assert.equal(existing503.tolerate, true, `${key} preserves existing 503 tolerance`);
  }

  // Generic statusless errors and plain objects are never matched as Web2TransportError.
  for (const generic of [
    new Error("The reply is unknown."),
    new TypeError("Failed to fetch"),
    Object.assign(new Error("spoofed"), { web2Transport: true }),
  ]) {
    assert.equal(isWeb2TransportError(generic), false);
    assert.equal(
      classifyObserveFailure({ key: "register-host", error: generic, temporaryCount: 0, temporaryLimit: 5 }).tolerate,
      false,
    );
  }

  // Client fetch rejection throws Web2TransportError; stoppedFailureFromError keeps safe fallback.
  const fetchAbortClient = createWeb2WizardClient(async () => {
    throw new TypeError("aborted");
  });
  await assert.rejects(
    () => fetchAbortClient.state(),
    (err: unknown) => {
      assert.equal(isWeb2TransportError(err), true);
      assert.deepEqual(stoppedFailureFromError(err), { kind: "stopped", message: "This step did not complete." });
      return true;
    },
  );

  // Interrupted reader.read() after 200 (ok) headers throws Web2TransportError (tolerated for audited reads, refused for activation-reconcile).
  const bodyAbortClient = createWeb2WizardClient(async () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          controller.error(new TypeError("stream aborted"));
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
  await assert.rejects(
    () => bodyAbortClient.state(),
    (err: unknown) => {
      assert.equal(isWeb2TransportError(err), true);
      assert.equal(
        classifyObserveFailure({ key: "register-host", error: err, temporaryCount: 0, temporaryLimit: 5 }).tolerate,
        true,
      );
      assert.equal(
        classifyObserveFailure({ key: "activation-reconcile", error: err, temporaryCount: 0, temporaryLimit: 5 }).tolerate,
        false,
      );
      assert.deepEqual(stoppedFailureFromError(err), { kind: "stopped", message: "This step did not complete." });
      return true;
    },
  );

  // Interrupted reader.read() after non-OK HTTP headers (401, 403, 409) always throws Web2TransportError
  // with .status preserved: 401 still ends the session before transient (web2-wizard.tsx:312);
  // 409/403 continue on audited register-host/install-observe (within temporaryLimit; followed by api.state() check)
  // and stop immediately on activation-reconcile.
  for (const status of [401, 403, 409, 503] as const) {
    const httpAbortClient = createWeb2WizardClient(async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new TypeError("stream aborted"));
          },
        }),
        { status, headers: { "content-type": "application/json" } },
      ),
    );
    await assert.rejects(
      () => httpAbortClient.state(),
      (err: unknown) => {
        assert.equal(isWeb2TransportError(err), true, `HTTP ${status} interrupted body throws Web2TransportError`);
        assert.equal((err as { status?: number }).status, status);
        assert.equal(isWeb2SessionEnded(err), status === 401);
        assert.equal(
          classifyObserveFailure({ key: "register-host", error: err, temporaryCount: 0, temporaryLimit: 5 }).tolerate,
          true,
        );
        assert.equal(
          classifyObserveFailure({ key: "activation-reconcile", error: err, temporaryCount: 0, temporaryLimit: 5 }).tolerate,
          false,
        );
        return true;
      },
    );
  }

  // A complete (untyped) HTTP 503 on activation-reconcile retains existing 503 tolerance.
  const complete503Client = createWeb2WizardClient(async () =>
    new Response(JSON.stringify({ code: "web2_activation_directory_unavailable", error: "Temporary outage." }), {
      status: 503,
      headers: { "content-type": "application/json" },
    }),
  );
  await assert.rejects(
    () => complete503Client.state(),
    (err: unknown) => {
      assert.equal(isWeb2TransportError(err), false);
      assert.equal((err as { status?: number }).status, 503);
      assert.equal(
        classifyObserveFailure({ key: "activation-reconcile", error: err, temporaryCount: 0, temporaryLimit: 5 }).tolerate,
        true,
      );
      return true;
    },
  );

  // Over-limit body and malformed JSON reject distinctly (never Web2TransportError, never tolerated).
  const overLimitClient = createWeb2WizardClient(async () =>
    new Response(new Uint8Array(262145), { status: 200, headers: { "content-type": "application/json" } }),
  );
  await assert.rejects(
    () => overLimitClient.state(),
    (err: unknown) => {
      assert.equal(isWeb2TransportError(err), false);
      assert.equal(err instanceof Error && err.message, "The runner response exceeds the setup limit.");
      assert.equal(
        classifyObserveFailure({ key: "register-host", error: err, temporaryCount: 0, temporaryLimit: 5 }).tolerate,
        false,
      );
      return true;
    },
  );

  const badJsonClient = createWeb2WizardClient(async () =>
    new Response("{bad", { status: 200, headers: { "content-type": "application/json" } }),
  );
  await assert.rejects(
    () => badJsonClient.state(),
    (err: unknown) => {
      assert.equal(isWeb2TransportError(err), false);
      assert.equal((err as { status?: number }).status, 200);
      assert.equal(err instanceof Error && err.message, "The server’s answer was incomplete. Try again.");
      assert.equal(
        classifyObserveFailure({ key: "register-host", error: err, temporaryCount: 0, temporaryLimit: 5 }).tolerate,
        false,
      );
      return true;
    },
  );
});

test("HTTP server maps coded AssertionError to 409/503 JSON, withholds raw assertions, and surfaces codes through client", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "pirate-wizard-http-w1-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let mode:
    | "known-assertion"
    | "unknown-assertion"
    | "unavailable-assertion"
    | "raw-assertion"
    | "generated-assertion"
    | "community-409"
    | "key-service-lasting"
    | "key-service-plan"
    | "key-service-return"
    | "key-service-expired"
    | "key-service-other" = "known-assertion";

  const fakeWeb2 = {
    snapshot: () => ({
      schema: "pirate.web2-wizard-view/1",
      revision: 1,
      phase: "running",
      busy: false,
      signingOrigin: null,
      serverPublisher: null,
      publishing: null,
      activation: null,
      notice: "test",
      policy: {
        chainId: 6343,
        serviceOrigin: "https://hosted.example",
        admissionPolicy: {
          version: UNREGISTERED_OWNER_POLICY_VERSION,
          sha256: UNREGISTERED_OWNER_POLICY_HASH,
        },
        controllerInitialWei: "0",
        publisherInitialWei: "0",
      },
      selection: null,
      challenge: null,
      enrollment: null,
      controllerAuthorized: false,
      registrationRetryRequired: false,
      installationUnconfirmed: false,
      fundingAvailable: false,
      fundingAuthorized: false,
      recipients: [],
      installationAvailable: true,
      installPlan: null,
      installationApproved: false,
      installationChallenge: null,
      observation: null,
      mediaStorage: null,
      speechCredential: null,
      telegram: null,
      dns: null,
    }),
    async send() {
      if (mode === "known-assertion") {
        assert(false, "web2_private_practice_activation_plan_missing");
      }
      if (mode === "unknown-assertion") {
        assert(false, "web2_custom_invariant_failed");
      }
      if (mode === "unavailable-assertion") {
        assert(false, "directory_binding_event_unavailable");
      }
      if (mode === "raw-assertion") {
        assert(false, "leaked secret=fixture-token-999 failed");
      }
      if (mode === "generated-assertion") {
        assert.equal(1, 2);
      }
      if (mode === "key-service-lasting") throw new KeyServiceRefused("install_handover_required", 409);
      if (mode === "key-service-plan") throw new KeyServiceRefused("web2_plan_policy_changed", 409);
      if (mode === "key-service-return") throw new KeyServiceRefused("web2_plan_return_not_permitted", 409);
      if (mode === "key-service-expired") throw new KeyServiceRefused("web2_plan_evidence_expired", 409);
      if (mode === "key-service-other") throw new KeyServiceRefused("web2_custom_refusal", 409);
      throw new CommunityError("web2_private_practice_activation_plan_missing", 409);
    },
    async settled() {},
    publishingAttachment: async () => {
      throw new Error("unused");
    },
  } as unknown as Web2Setup;

  const server = createWizardServer(
    undefined,
    dir,
    { infisical: false, cloudflare: false },
    {
      web2: fakeWeb2,
      authorizeWeb2: async () => {},
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const origin = `http://127.0.0.1:${addr.port}`;

  const client = createWeb2WizardClient((input, init) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
    return fetch(`${origin}${path}`, {
      ...init,
      headers: { ...(init?.headers as Record<string, string>), Origin: origin },
    });
  });
  const snap = await client.state();

  // 1. Known coded AssertionError -> 409 with exact web2Corrections message + code.
  const diagnostics: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => diagnostics.push(args));
  mode = "known-assertion";
  const err1 = await client
    .send("activation-reconcile", {}, snap)
    .then(() => null, (e: unknown) => e);
  assert.ok(err1 instanceof Error);
  assert.equal((err1 as { status?: number }).status, 409);
  assert.equal(
    (err1 as { code?: string }).code,
    "web2_private_practice_activation_plan_missing",
  );
  const stopped1 = stoppedFailureFromError(err1);
  assert.equal(stopped1.code, "web2_private_practice_activation_plan_missing");
  assert.match(stopped1.detail ?? "", /saved installation plan is missing/);

  // 2. Unknown snake-case AssertionError -> coded 409 with safe fallback message.
  mode = "unknown-assertion";
  const err2 = await client
    .send("activation-reconcile", {}, snap)
    .then(() => null, (e: unknown) => e);
  assert.ok(err2 instanceof Error);
  assert.equal((err2 as { status?: number }).status, 409);
  assert.equal((err2 as { code?: string }).code, "web2_custom_invariant_failed");
  assert.equal(err2.message, "This step didn’t finish. Try again. If this message returns, check the setup log on this server.");

  // 3. Snake-case *_unavailable AssertionError -> coded 503.
  mode = "unavailable-assertion";
  const err3 = await client
    .send("activation-reconcile", {}, snap)
    .then(() => null, (e: unknown) => e);
  assert.ok(err3 instanceof Error);
  assert.equal((err3 as { status?: number }).status, 503);
  assert.equal(
    (err3 as { code?: string }).code,
    "directory_binding_event_unavailable",
  );

  // A refusal of the key service names its code to the owner, and says whether trying again can help.
  for (const [next, code, text] of [["key-service-lasting", "install_handover_required", /Trying again won’t help\./],
    ["key-service-plan", "web2_plan_policy_changed", /Trying again won’t help\. Check the server log/],
    ["key-service-return", "web2_plan_return_not_permitted", /Trying again won’t help\. Check the server log/],
    ["key-service-expired", "web2_plan_evidence_expired", /Try again\. If this message returns/],
    ["key-service-other", "web2_custom_refusal", /Try again\. If this message returns/]] as const) {
    mode = next;
    const refusal = stoppedFailureFromError(await client.send("activation-reconcile", {}, snap).then(() => null, (e: unknown) => e));
    assert.equal(refusal.code, code);
    assert.match(refusal.detail ?? "", text);
    assert.ok(refusal.detail?.endsWith(code), refusal.detail);
  }

  // 4. Raw/arbitrary AssertionError -> uncoded 502 with message withheld.
  mode = "raw-assertion";
  const res4 = await fetch(`${origin}/api/web2/activation-reconcile`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "X-Wizard-Token": snap.csrf,
    },
    body: JSON.stringify({ revision: snap.view.revision }),
  });
  assert.equal(res4.status, 502);
  const body4 = (await res4.json()) as { code?: string; error: string };
  assert.equal(body4.code, undefined);
  assert.ok(!JSON.stringify(body4).includes("fixture-token-999"));
  assert.deepEqual(diagnostics[0], [{
    action: "activation-reconcile", step: "request", httpStatus: 409,
    code: "web2_private_practice_activation_plan_missing", elapsedMs: assertElapsed(diagnostics[0]),
  }]);
  assert.deepEqual(diagnostics.at(-1), [{
    action: "activation-reconcile", step: "request", httpStatus: 502,
    code: "unknown", elapsedMs: assertElapsed(diagnostics.at(-1)),
  }]);
  assert.doesNotMatch(JSON.stringify(diagnostics), /fixture-token|web2_custom/);
  function assertElapsed(entry?: unknown[]) {
    const { elapsedMs } = entry?.[0] as { elapsedMs: number };
    assert.ok(elapsedMs >= 0);
    return elapsedMs;
  }

  // 5. Generated AssertionError (assert.equal(1, 2)) -> uncoded 502 with details withheld.
  mode = "generated-assertion";
  const res5 = await fetch(`${origin}/api/web2/activation-reconcile`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "X-Wizard-Token": snap.csrf,
    },
    body: JSON.stringify({ revision: snap.view.revision }),
  });
  assert.equal(res5.status, 502);
  const body5 = (await res5.json()) as { code?: string; error: string };
  assert.equal(body5.code, undefined);
  assert.equal(body5.error, "This step didn’t finish. Try again. If this message returns, check the setup log on this server.");

  // 6. Coded CommunityError 409 behaves identically.
  mode = "community-409";
  const err6 = await client
    .send("activation-reconcile", {}, snap)
    .then(() => null, (e: unknown) => e);
  assert.ok(err6 instanceof Error);
  assert.equal((err6 as { status?: number }).status, 409);
  assert.equal(
    (err6 as { code?: string }).code,
    "web2_private_practice_activation_plan_missing",
  );
});

test("activation-confirm and activation-reconcile wait cleanly through transaction_pending and safe_block_pending while preserving fail-closed verification", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "pirate-wizard-act-lag-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const CHAIN_ID = 6343;
  const directory = "0x1111111111111111111111111111111111111111" as Address;
  const posts = "0x2222222222222222222222222222222222222222" as Address;
  const learningAddr = "0x3333333333333333333333333333333333333333" as Address;
  const danceAddr = "0x4444444444444444444444444444444444444444" as Address;
  const captureAddr = "0x5555555555555555555555555555555555555555" as Address;
  const controller = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8" as Address;
  const publisher = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc" as Address;
  const registrar = "0x90f79bf6eb2c4f870365e785982e1f101e93b906" as Address;
  const communityKey = ("0x" + "1".repeat(64)) as Hex;
  const installationId = ("0x" + "2".repeat(64)) as Hex;
  const communityId = directoryInstanceId(CHAIN_ID, communityKey);
  const origin = "https://lag-test.example";
  const dirBytecode = directoryV3Runtime;
  const dirCodeHash = directoryV3Build.runtimeCodeHash;
  const postsCodeHash = hashText("posts-runtime");

  const configRev1 = {
    schema: "pirate.community-config/4" as const,
    chainId: CHAIN_ID,
    directory,
    communityKey,
    communityId,
    installationId,
    controller,
    publisher,
    configurationRevision: 1,
    postsContract: posts,
    operatorPayments: zeroAddress,
    learningRecords: zeroAddress,
    app: { label: "Lag Test Community", origin },
    feed: { signingKeyId: "pub-1", endpoint: `${origin}/api/feed` },
    policies: {
      admission: {
        version: UNREGISTERED_OWNER_POLICY_VERSION,
        sha256: UNREGISTERED_OWNER_POLICY_HASH,
      },
      moderationSigner: publisher,
    },
    publisherRevocations: [],
  };
  const rev1Bytes = new TextEncoder().encode(canonical(configRev1));
  const rev1Pin = await preparePin(rev1Bytes, "application/json");
  const rev1Sha = hashJson(configRev1);

  const directoryProfile = web2ProfileDocument({
    schema: "pirate.web2-directory/3",
    chainId: CHAIN_ID,
    directory,
    directoryCodeHash: dirCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: "a".repeat(40),
    deploymentBlock: 1n,
    communityKey,
    communityId,
    installationId,
  });

  const regTxHash = hashText("reg-tx-1");
  const regBlockHash = hashText("block-10");
  const actTxHash = hashText("act-tx-1");
  const actBlockHash = hashText("block-25");
  const safe12Hash = hashText("block-12");
  const nowSec = 1_796_000_100n;

  const draft = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1",
    name: "Lag Test Community",
    origin,
    deployment: {
      schema: "pirate.community-deployment/2",
      name: "Lag Test Community",
      origin,
      planId: "a".repeat(64),
      postingPeriod: "weekly-v1",
      rpcUrl: "https://rpc.example",
      ipfsGateways: ["https://ipfs.example"],
      managedOrigin: "https://managed.example",
      posts: {
        address: posts,
        runtimeCodeHash: postsCodeHash,
        deploymentBlock: "1",
      },
      freshness: { maxSafeBlockAgeSeconds: "120" },
      directoryProfile,
    },
    enrollment: {
      schema: "pirate.hosted-enrollment-status/1",
      enrollmentId: hashText("enroll-lag-1"),
      communityId,
      installationId,
      profile: directoryProfile,
      configurationUri: rev1Pin.uri,
      operations: [
        {
          kind: "registration",
          state: "consumed",
          transactionHash: regTxHash,
          receipt: {
            transactionHash: regTxHash,
            blockNumber: "10",
            blockHash: regBlockHash,
          },
        },
      ],
    },
    configuration: configRev1,
  });

  const template: Web2PrivatePracticePolicySelection = {
    schema: "pirate.web2-private-practice-policy/1",
    learning: {
      study: true,
      karaoke: true,
      contract: learningAddr,
      releaseHash: digest({ release: "lag-test" }),
      speechAdmission: {
        keyGeneration: "gen-1",
        dailyUnits: 50,
        websiteStudyReservedUnits: 10,
        telegramTrialUnits: 0,
      },
      speechBudget: { service: "operator", className: "SpeechBudget" },
      karaokeOperator: {
        service: "operator",
        stateRoot: "/tmp/operator",
        address: controller,
        issuerAddress: publisher,
        communityAddress: controller,
        paymentChainId: CHAIN_ID,
        signatureChainId: CHAIN_ID,
        paymentToken: "0x0000000000000000000000000000000000000001" as Address,
        rpcUrl: "https://rpc.example",
        signerKeyFile: "/tmp/karaoke.key",
        operatorKeyFile: "/tmp/operator.key",
        quoteValidFrom: 1_700_000_000,
        quoteValidUntil: 2_000_000_000,
      },
    },
    dance: {
      policy: {
        version: "pirate.dance-private-policy/2",
        configurationRevision: 2,
        rulesEpoch: 0,
        mediaEpoch: 0,
        captureTtlMs: 600_000,
        consent: {
          version: "private-review-v2",
          termsHash: hashText("Private practice terms."),
          publicityPolicyHash: hashText("unit-publicity/2"),
          text: "Private practice terms.",
          admission: "admitted",
        },
        rulesDocument: "private-rules-v2",
        rubricText: "Stay on rhythm.",
        mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
      },
      source: (() => {
        const domain = { chainId: 6343n, verifier: danceAddr, communityId };
        const pin = {
          directory,
          directoryRuntimeHash: dirCodeHash,
          learningRecords: learningAddr,
          learningRecordsRuntimeHash: dirCodeHash,
          posts,
          postsRuntimeHash: postsCodeHash,
          executionRule: keccak256(stringToHex("directory-current-publisher/1")),
          deploymentBlock: 10n,
          runtimeCodeHash: dirCodeHash,
        };
        return {
          schema: "pirate.dance-canonical-source/2" as const,
          domain: { chainId: "6343", verifier: danceAddr, communityId },
          pin: { ...pin, deploymentBlock: "10" },
          sourceHash: danceSourceHash(domain, pin),
          capturePolicy: captureAddr,
          capturePolicyRuntimeHash: hashText("cp-runtime"),
        };
      })(),
      rendererService: "dance-renderer",
      rendererStateRoot: "/tmp/dance-renderer",
      publisherKeyFile: "/tmp/dance-pub.key",
    },
  };

  const ipfsStore = new Map<string, Uint8Array>([
    [rev1Pin.uri.slice("ipfs://".length), rev1Bytes],
  ]);

  let latestHead = 12n, safeHead = 12n;
  let actReceiptState: "missing" | "offline" | "success" | "reverted" = "missing";
  let rev2Uri = "";
  let rev2Sha: Hex = ("0x" + "0".repeat(64)) as Hex;
  let danceAdmitted = true;
  let validFromSaved = 0n;
  let expiresAtSaved = 0n;

  const blockMap = (): Record<string, { number: bigint; hash: Hex; timestamp: bigint }> => ({
    "10": { number: 10n, hash: regBlockHash, timestamp: nowSec - 60n },
    "12": { number: 12n, hash: safe12Hash, timestamp: nowSec - 30n },
    "25": { number: 25n, hash: actBlockHash, timestamp: nowSec - 5n },
  });

  const makeConfigLog = (
    revision: bigint,
    learningRecords: Address,
    sha256Digest: Hex,
    uri: string,
    blockNumber: bigint,
    blockHash: Hex,
    transactionHash: Hex,
    logIndex: number,
  ) => {
    const eventAbi = directoryV3Abi.find(
      (item) => item.type === "event" && item.name === "ConfigurationPublished",
    )!;
    const topics = encodeEventTopics({
      abi: directoryV3Abi,
      eventName: "ConfigurationPublished",
      args: { communityId },
    });
    const nonIndexed = eventAbi.inputs.filter((i) => !i.indexed);
    const data = encodeAbiParameters(nonIndexed, [
      revision,
      controller,
      publisher,
      zeroAddress,
      learningRecords,
      sha256Digest,
      uri,
    ]);
    return {
      address: directory,
      topics,
      data,
      blockNumber,
      blockHash,
      transactionHash,
      logIndex,
      removed: false,
      args: {
        communityId,
        revision,
        controller,
        publisher,
        operatorPayments: zeroAddress,
        learningRecords,
        sha256Digest,
        uri,
      },
    };
  };

  const makeOriginLog = (
    configurationRevision: bigint,
    blockNumber: bigint,
    blockHash: Hex,
    transactionHash: Hex,
    logIndex: number,
  ) => {
    const eventAbi = directoryV3Abi.find(
      (item) => item.type === "event" && item.name === "OriginConfigured",
    )!;
    const topics = encodeEventTopics({
      abi: directoryV3Abi,
      eventName: "OriginConfigured",
      args: { communityId },
    });
    const nonIndexed = eventAbi.inputs.filter((i) => !i.indexed);
    const data = encodeAbiParameters(nonIndexed, [
      configurationRevision,
      {
        sha256Digest: hashText(origin),
        revision: 1n,
        controllerRevision: 1n,
      },
    ]);
    return {
      address: directory,
      topics,
      data,
      blockNumber,
      blockHash,
      transactionHash,
      logIndex,
      removed: false,
    };
  };

  const mockClient = {
    getChainId: async () => CHAIN_ID,
    getBlock: async (args: { blockTag?: string; blockNumber?: bigint }) => {
      const blocks = blockMap();
      if (args.blockTag === "safe") return safeHead === 0n ? { ...blocks["12"]!, number: 0n } : blocks[String(safeHead)]!;
      if (args.blockTag === "latest") return blocks[String(latestHead)]!;
      return blocks[String(args.blockNumber)]!;
    },
    getCode: async () => dirBytecode,
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      if (hash === regTxHash) {
        return {
          status: "success",
          transactionHash: regTxHash,
          blockNumber: 10n,
          blockHash: regBlockHash,
          logs: [
            makeConfigLog(1n, zeroAddress, rev1Sha, rev1Pin.uri, 10n, regBlockHash, regTxHash, 0),
            makeOriginLog(1n, 10n, regBlockHash, regTxHash, 1),
          ],
        };
      }
      if (hash === actTxHash) {
        if (actReceiptState === "missing") {
          throw new TransactionReceiptNotFoundError({ hash });
        }
        if (actReceiptState === "offline") throw new Error("fixture RPC offline");
        return {
          status: actReceiptState,
          transactionHash: actTxHash,
          blockNumber: 25n,
          blockHash: actBlockHash,
          logs:
            actReceiptState === "success"
              ? [
                  makeConfigLog(
                    2n,
                    learningAddr,
                    rev2Sha,
                    rev2Uri,
                    25n,
                    actBlockHash,
                    actTxHash,
                    0,
                  ),
                  makeOriginLog(2n, 25n, actBlockHash, actTxHash, 1),
                ]
              : [],
        };
      }
      throw new Error("unknown tx");
    },
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      const all = [
        makeConfigLog(1n, zeroAddress, rev1Sha, rev1Pin.uri, 10n, regBlockHash, regTxHash, 0),
        ...(latestHead >= 25n && rev2Uri && actReceiptState !== "reverted"
          ? [
              makeConfigLog(
                2n,
                learningAddr,
                rev2Sha,
                rev2Uri,
                25n,
                actBlockHash,
                actTxHash,
                0,
              ),
            ]
          : []),
      ];
      return all.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock);
    },
    readContract: async (args: { address: Address; functionName: string; blockNumber?: bigint }) => {
      const rev = (args.blockNumber ?? latestHead) >= 25n && rev2Uri && actReceiptState !== "reverted" ? 2n : 1n;
      if (args.address.toLowerCase() === directory) {
        switch (args.functionName) {
          case "getCommunity":
            return {
              configurationRevision: rev,
              listed: true,
              listingRevision: 1n,
              configuration: {
                controller,
                publisher,
                operatorPayments: zeroAddress,
                learningRecords: rev === 2n ? learningAddr : zeroAddress,
                sha256Digest: rev === 2n ? rev2Sha : rev1Sha,
                uri: rev === 2n ? rev2Uri : rev1Pin.uri,
              },
            };
          case "getBinding":
            return { communityKey, installationId };
          case "getOrigin":
            return {
              sha256Digest: hashText(origin),
              revision: 1n,
              controllerRevision: 1n,
            };
          case "isDiscoverable":
            return false;
          case "isWeb2Verified":
            return false;
          case "isHnsVerified":
            return false;
          case "getWeb2Verification":
            return [0n, { originHash: ("0x" + "0".repeat(64)) as Hex, observedAt: 0n, validUntil: 0n }] as const;
          case "getHnsAttachment":
            return [0n, { nameHash: ("0x" + "0".repeat(64)) as Hex, observedAt: 0n, validUntil: 0n }] as const;
          case "getWeb2ProofAuthority":
          case "getHnsProofAuthority":
            return [registrar, 1n, 0n] as const;
          case "getWeb2ProofGeneration":
          case "getHnsProofGeneration":
            return 1n;
        }
      }
      if (args.address.toLowerCase() === learningAddr) {
        if (args.functionName === "communityId") return communityId;
        if (args.functionName === "isAdmitted") return true;
      }
      if (args.address.toLowerCase() === danceAddr) {
        if (args.functionName === "communityId") return communityId;
        if (args.functionName === "learningRecords") return learningAddr;
        if (args.functionName === "isAdmitted") return danceAdmitted;
        if (args.functionName === "ownerContext") {
          return [
            1n,
            2n,
            controller,
            controller,
            validFromSaved,
            expiresAtSaved,
          ] as const;
        }
      }
      throw new Error(`unexpected readContract ${args.address}.${args.functionName}`);
    },
  } as unknown as PublicClient;

  let hostActivateCalls = 0;
  let runtimeActivateCalls = 0;

  const { communityId: _c, communityKey: _k, installationId: _i, ...dirDeployment } =
    directoryProfile;

  const openSetup = (activationRecorded?: () => Promise<boolean>) =>
    createWeb2ActivationSetup(dir, {
      activation: {
        ...(activationRecorded && { activationRecorded }),
        template,
        chain: {
          client: mockClient,
          send: async (request: Request) => {
            const cid = request.url.split("/ipfs/")[1] ?? "";
            const bytes = ipfsStore.get(cid);
            if (!bytes) return new Response("not found", { status: 404 });
            return new Response(new Uint8Array(bytes), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          },
          now: () => nowSec,
          maxSafeBlockAgeSeconds: 120n,
          deployment: dirDeployment,
          registrar,
          registrarRevision: 1n,
        },
        activate: async () => {
          hostActivateCalls++;
          return hashText("activation-digest-1");
        },
      },
      pinConfiguration: async (pin) => {
        rev2Uri = pin.uri;
        rev2Sha = pin.sha256;
        ipfsStore.set(pin.uri.slice("ipfs://".length), pin.bytes);
      },
      activateRuntime: async () => {
        runtimeActivateCalls++;
        return { restartElapsedMs: 1234 };
      },
      now: () => Number(nowSec),
    });

  const setup = await openSetup();
  await setup.act("activation-prepare", {}, draft);
  const prepared = setup.snapshot()!;
  assert.equal(prepared.prepared, true);
  assert.equal(prepared.waitingForSafeBlock, false);

  const rawSidecarAfterPrepare = JSON.parse(
    await readFile(join(dir, "web2-activation-sidecar.json"), "utf8"),
  ) as { validFromSeconds: number; expiresAtSeconds: number };
  validFromSaved = BigInt(rawSidecarAfterPrepare.validFromSeconds);
  expiresAtSaved = BigInt(rawSidecarAfterPrepare.expiresAtSeconds);

  // 1. activation-confirm while transaction receipt is not yet indexed returns cleanly
  //    (no throw) with durable transactionHash + waitingForSafeBlock: true and 0 host activations.
  await setup.act(
    "activation-confirm",
    { transactionHash: actTxHash, requestDigest: prepared.requestDigest },
    draft,
  );
  const afterConfirm = setup.snapshot()!;
  assert.equal(afterConfirm.transactionHash, actTxHash);
  assert.equal(afterConfirm.confirmedOnChain, false);
  assert.equal(afterConfirm.pending, true);
  assert.equal(afterConfirm.waitingForSafeBlock, true);
  assert.equal(afterConfirm.live, false);
  assert.equal(hostActivateCalls, 0);
  assert.equal(runtimeActivateCalls, 0);

  actReceiptState = "offline";
  await assert.rejects(
    () => setup.act("activation-reconcile", {}, draft),
    (error: unknown) => error instanceof CommunityError &&
      error.status === 503 && error.code === "web2_activation_directory_unavailable",
  );
  assert.equal(setup.snapshot()?.transactionHash, actTxHash);

  // 2. Receipt lands at block 25, but the node still reports latest at block 12.
  //    Poll activation-reconcile 12 times (>15s / >OBSERVE_TEMPORARY_LIMIT=5): every poll
  //    succeeds cleanly with waitingForSafeBlock: true and NEVER activates prematurely.
  actReceiptState = "success";
  for (let i = 0; i < 12; i++) {
    await setup.act("activation-reconcile", {}, draft);
    const snap = setup.snapshot()!;
    assert.equal(snap.waitingForSafeBlock, true);
    assert.equal(snap.confirmedOnChain, false);
    assert.equal(snap.pending, true);
    assert.equal(snap.live, false);
  }
  assert.equal(hostActivateCalls, 0);
  assert.equal(runtimeActivateCalls, 0);

  // 3. Reload from disk mid-wait: sidecar retains exact 18-key schema and waitingForSafeBlock stays true.
  const persistedSidecar = JSON.parse(
    await readFile(join(dir, "web2-activation-sidecar.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(Object.keys(persistedSidecar).length, 18);
  const restarted = await openSetup();
  assert.equal(restarted.snapshot()?.waitingForSafeBlock, true);
  assert.equal(restarted.snapshot()?.confirmedOnChain, false);
  assert.equal(restarted.snapshot()?.transactionHash, actTxHash);

  // 4. Fail-closed check: a reverted receipt MUST still reject with 409 web2_activation_transaction_reverted.
  actReceiptState = "reverted";
  await assert.rejects(
    () => restarted.act("activation-reconcile", {}, draft),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.status === 409 &&
      err.code === "web2_activation_transaction_reverted",
  );
  assert.equal(hostActivateCalls, 0);

  // A failed approval can be given again, but only once the chain is sure of
  // the failure and the host keeps no record that names this transaction.
  const beforeRepeat = await readFile(join(dir, "web2-activation-sidecar.json"), "utf8");
  const repeatable = await openSetup(async () => false);
  await repeatable.act("activation-reconcile", {}, draft);
  assert.equal(repeatable.snapshot()?.transactionHash, actTxHash);
  latestHead = safeHead = 25n;
  const recorded = await openSetup(async () => true);
  await assert.rejects(
    () => recorded.act("activation-reconcile", {}, draft),
    (err: unknown) => err instanceof CommunityError && err.code === "web2_activation_transaction_reverted",
  );
  assert.equal(recorded.snapshot()?.transactionHash, actTxHash);
  await assert.rejects(
    () => repeatable.act("activation-reconcile", {}, draft),
    (err: unknown) => err instanceof CommunityError && err.status === 409 &&
      err.code === "web2_activation_approval_failed",
  );
  const again = (await openSetup(async () => false)).snapshot()!;
  assert.equal(again.transactionHash, null);
  assert.equal(again.waitingForSafeBlock, false);
  assert.equal(again.requestDigest, prepared.requestDigest);
  assert.equal(hostActivateCalls, 0);
  await writeFile(join(dir, "web2-activation-sidecar.json"), beforeRepeat, { mode: 0o600 });
  latestHead = safeHead = 12n;

  // 5. Fail-closed check: latest catches up, but dance contract is not admitted -> rejects 409!
  actReceiptState = "success";
  latestHead = 25n;
  // A later activation must keep waiting even though the receipt and the
  // expected configuration are already visible at the latest block.
  safeHead = 0n;
  const later = await openSetup();
  await later.act("activation-reconcile", {}, draft);
  assert.equal(later.snapshot()?.confirmedOnChain, false);
  assert.equal(later.snapshot()?.waitingForSafeBlock, true);
  assert.equal(hostActivateCalls, 0);
  assert.equal(runtimeActivateCalls, 0);

  safeHead = latestHead;
  danceAdmitted = false;
  await assert.rejects(
    () => restarted.act("activation-reconcile", {}, draft),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.status === 409 &&
      err.code === "web2_activation_onchain_effect_incomplete",
  );
  assert.equal(hostActivateCalls, 0);

  // 6. Once safe catches up and all on-chain invariants pass, activation-reconcile
  //    completes host activation and marks live: true, waitingForSafeBlock: false.
  danceAdmitted = true;
  await restarted.act("activation-reconcile", {}, draft);
  const liveSnap = restarted.snapshot()!;
  assert.equal(liveSnap.confirmedOnChain, true);
  assert.equal(liveSnap.pending, false);
  assert.equal(liveSnap.waitingForSafeBlock, false);
  assert.equal(liveSnap.live, true);
  assert.equal(liveSnap.restartElapsedMs, 1234);
  safeHead = 0n;
  const reloaded = await openSetup();
  await reloaded.act("activation-prepare", {}, draft);
  await reloaded.act("activation-reconcile", {}, draft);
  assert.deepEqual(reloaded.snapshot(), liveSnap);
  assert.equal(hostActivateCalls, 1);
  assert.equal(runtimeActivateCalls, 1);
});

test("activation-reconcile recovers a lost transactionHash when canonical rev-2 and Dance epoch-1 activation settled on-chain without a second signature", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "pirate-wizard-act-lost-hash-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const CHAIN_ID = 6343;
  const directory = "0x1111111111111111111111111111111111111111" as Address;
  const posts = "0x2222222222222222222222222222222222222222" as Address;
  const learningAddr = "0x3333333333333333333333333333333333333333" as Address;
  const danceAddr = "0x4444444444444444444444444444444444444444" as Address;
  const captureAddr = "0x5555555555555555555555555555555555555555" as Address;
  const controller = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8" as Address;
  const publisher = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc" as Address;
  const registrar = "0x90f79bf6eb2c4f870365e785982e1f101e93b906" as Address;
  const communityKey = ("0x" + "3".repeat(64)) as Hex;
  const installationId = ("0x" + "4".repeat(64)) as Hex;
  const communityId = directoryInstanceId(CHAIN_ID, communityKey);
  const origin = "https://lost-hash-test.example";
  const dirBytecode = directoryV3Runtime;
  const dirCodeHash = directoryV3Build.runtimeCodeHash;
  const postsBytecode = "0x600160005260206000f3" as Hex;
  const postsCodeHash = keccak256(postsBytecode);
  const lrBytecode = "0x600260005260206000f3" as Hex;
  const lrCodeHash = keccak256(lrBytecode);
  const dvBytecode = "0x600360005260206000f3" as Hex;
  const dvCodeHash = keccak256(dvBytecode);

  const configRev1 = {
    schema: "pirate.community-config/4" as const,
    chainId: CHAIN_ID,
    directory,
    communityKey,
    communityId,
    installationId,
    controller,
    publisher,
    configurationRevision: 1,
    postsContract: posts,
    operatorPayments: zeroAddress,
    learningRecords: zeroAddress,
    app: { label: "Lost Hash Community", origin },
    feed: { signingKeyId: "pub-1", endpoint: `${origin}/api/feed` },
    policies: {
      admission: {
        version: UNREGISTERED_OWNER_POLICY_VERSION,
        sha256: UNREGISTERED_OWNER_POLICY_HASH,
      },
      moderationSigner: publisher,
    },
    publisherRevocations: [],
  };
  const rev1Bytes = new TextEncoder().encode(canonical(configRev1));
  const rev1Pin = await preparePin(rev1Bytes, "application/json");
  const rev1Sha = hashJson(configRev1);

  const directoryProfile = web2ProfileDocument({
    schema: "pirate.web2-directory/3",
    chainId: CHAIN_ID,
    directory,
    directoryCodeHash: dirCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: "a".repeat(40),
    deploymentBlock: 1n,
    communityKey,
    communityId,
    installationId,
  });

  const regTxHash = hashText("lost-hash-reg-tx-1");
  const regBlockHash = hashText("lost-hash-block-10");
  const actTxHash = hashText("lost-hash-act-tx-1");
  const actBlockHash = hashText("lost-hash-block-25");
  const safe12Hash = hashText("lost-hash-block-12");
  const nowSec = 1_796_000_100n;
  const actBlockTs = nowSec - 5n;

  const draft = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1",
    name: "Lost Hash Community",
    origin,
    deployment: {
      schema: "pirate.community-deployment/2",
      name: "Lost Hash Community",
      origin,
      planId: "b".repeat(64),
      postingPeriod: "weekly-v1",
      rpcUrl: "https://rpc.example",
      ipfsGateways: ["https://ipfs.example"],
      managedOrigin: "https://managed.example",
      posts: {
        address: posts,
        runtimeCodeHash: postsCodeHash,
        deploymentBlock: "1",
      },
      freshness: { maxSafeBlockAgeSeconds: "120" },
      directoryProfile,
    },
    enrollment: {
      schema: "pirate.hosted-enrollment-status/1",
      enrollmentId: hashText("enroll-lost-hash-1"),
      communityId,
      installationId,
      profile: directoryProfile,
      configurationUri: rev1Pin.uri,
      operations: [
        {
          kind: "registration",
          state: "consumed",
          transactionHash: regTxHash,
          receipt: {
            transactionHash: regTxHash,
            blockNumber: "10",
            blockHash: regBlockHash,
          },
        },
      ],
    },
    configuration: configRev1,
  });

  const danceDomain = { chainId: 6343n, verifier: danceAddr, communityId };
  const dancePin = {
    directory,
    directoryRuntimeHash: dirCodeHash,
    learningRecords: learningAddr,
    learningRecordsRuntimeHash: lrCodeHash,
    posts,
    postsRuntimeHash: postsCodeHash,
    executionRule: keccak256(stringToHex("directory-current-publisher/1")),
    deploymentBlock: 10n,
    runtimeCodeHash: dvCodeHash,
  };
  const expectedSourceHash = danceSourceHash(danceDomain, dancePin);

  const template: Web2PrivatePracticePolicySelection = {
    schema: "pirate.web2-private-practice-policy/1",
    learning: {
      study: true,
      karaoke: true,
      contract: learningAddr,
      releaseHash: digest({ release: "lost-hash-test" }),
      speechAdmission: {
        keyGeneration: "gen-1",
        dailyUnits: 50,
        websiteStudyReservedUnits: 10,
        telegramTrialUnits: 0,
      },
      speechBudget: { service: "operator", className: "SpeechBudget" },
      karaokeOperator: {
        service: "operator",
        stateRoot: "/tmp/operator",
        address: controller,
        issuerAddress: publisher,
        communityAddress: controller,
        paymentChainId: CHAIN_ID,
        signatureChainId: CHAIN_ID,
        paymentToken: "0x0000000000000000000000000000000000000001" as Address,
        rpcUrl: "https://rpc.example",
        signerKeyFile: "/tmp/karaoke.key",
        operatorKeyFile: "/tmp/operator.key",
        quoteValidFrom: 1_700_000_000,
        quoteValidUntil: 2_000_000_000,
      },
    },
    dance: {
      policy: {
        version: "pirate.dance-private-policy/2",
        configurationRevision: 2,
        rulesEpoch: 0,
        mediaEpoch: 0,
        captureTtlMs: 600_000,
        consent: {
          version: "private-review-v2",
          termsHash: hashText("Private practice terms."),
          publicityPolicyHash: hashText("unit-publicity/2"),
          text: "Private practice terms.",
          admission: "admitted",
        },
        rulesDocument: "private-rules-v2",
        rubricText: "Stay on rhythm.",
        mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
      },
      source: {
        schema: "pirate.dance-canonical-source/2" as const,
        domain: { chainId: "6343", verifier: danceAddr, communityId },
        pin: { ...dancePin, deploymentBlock: "10" },
        sourceHash: expectedSourceHash,
        capturePolicy: captureAddr,
        capturePolicyRuntimeHash: hashText("cp-runtime"),
      },
      rendererService: "dance-renderer",
      rendererStateRoot: "/tmp/dance-renderer",
      publisherKeyFile: "/tmp/dance-pub.key",
    },
  };

  const ipfsStore = new Map<string, Uint8Array>([
    [rev1Pin.uri.slice("ipfs://".length), rev1Bytes],
  ]);

  let latestHead = 12n, safeHead = 12n;
  // A second approval of the same batch, sent after the first one worked.
  const secondTxHash = hashText("lost-hash-act-tx-2");
  let secondReceipt: "reverted" | "missing" = "reverted";
  let rev2Uri = "";
  let rev2Sha: Hex = ("0x" + "0".repeat(64)) as Hex;
  let validFromSaved = 0n;
  let expiresAtSaved = 0n;
  let commandIdSaved: Hex = ("0x" + "0".repeat(64)) as Hex;
  let commandHashSaved: Hex = ("0x" + "0".repeat(64)) as Hex;
  const controllerResourceId = ("0x" + "0".repeat(24) + controller.slice(2)) as Hex;

  const makeConfigLog = (
    revision: bigint,
    learningRecords: Address,
    sha256Digest: Hex,
    uri: string,
    blockNumber: bigint,
    blockHash: Hex,
    transactionHash: Hex,
    logIndex: number,
  ) => {
    const eventAbi = directoryV3Abi.find(
      (item) => item.type === "event" && item.name === "ConfigurationPublished",
    )!;
    const topics = encodeEventTopics({
      abi: directoryV3Abi,
      eventName: "ConfigurationPublished",
      args: { communityId },
    });
    const nonIndexed = eventAbi.inputs.filter((i) => !i.indexed);
    const data = encodeAbiParameters(nonIndexed, [
      revision,
      controller,
      publisher,
      zeroAddress,
      learningRecords,
      sha256Digest,
      uri,
    ]);
    return {
      address: directory,
      topics,
      data,
      blockNumber,
      blockHash,
      transactionHash,
      logIndex,
      removed: false,
      args: {
        communityId,
        revision,
        controller,
        publisher,
        operatorPayments: zeroAddress,
        learningRecords,
        sha256Digest,
        uri,
      },
    };
  };

  const makeOriginLog = (
    configurationRevision: bigint,
    blockNumber: bigint,
    blockHash: Hex,
    transactionHash: Hex,
    logIndex: number,
  ) => {
    const eventAbi = directoryV3Abi.find(
      (item) => item.type === "event" && item.name === "OriginConfigured",
    )!;
    const topics = encodeEventTopics({
      abi: directoryV3Abi,
      eventName: "OriginConfigured",
      args: { communityId },
    });
    const nonIndexed = eventAbi.inputs.filter((i) => !i.indexed);
    const data = encodeAbiParameters(nonIndexed, [
      configurationRevision,
      {
        sha256Digest: hashText(origin),
        revision: 1n,
        controllerRevision: 1n,
      },
    ]);
    return {
      address: directory,
      topics,
      data,
      blockNumber,
      blockHash,
      transactionHash,
      logIndex,
      removed: false,
    };
  };

  const makeDanceAppliedLog = (
    blockNumber: bigint,
    blockHash: Hex,
    transactionHash: Hex,
    logIndex: number,
  ) => {
    const eventAbi = danceVerdictsAbi.find(
      (item) => item.type === "event" && item.name === "CommandAppliedV2",
    )!;
    const topics = encodeEventTopics({
      abi: danceVerdictsAbi,
      eventName: "CommandAppliedV2",
      args: {
        caller: controller,
        commandId: commandIdSaved,
        operation: danceOperation.configureOwner,
      },
    });
    const nonIndexed = eventAbi.inputs.filter((i) => !i.indexed);
    const data = encodeAbiParameters(nonIndexed, [
      commandHashSaved,
      controllerResourceId,
      1n,
      actBlockTs,
    ]);
    return {
      address: danceAddr,
      topics,
      data,
      blockNumber,
      blockHash,
      transactionHash,
      logIndex,
      removed: false,
    };
  };

  const blockMap = () => ({
    "10": {
      number: 10n,
      hash: regBlockHash,
      timestamp: nowSec - 60n,
      transactions: [
        {
          hash: regTxHash,
          blockNumber: 10n,
          blockHash: regBlockHash,
          transactionIndex: 0,
        },
      ],
    },
    "12": {
      number: 12n,
      hash: safe12Hash,
      timestamp: nowSec - 30n,
      transactions: [],
    },
    "25": {
      number: 25n,
      hash: actBlockHash,
      timestamp: actBlockTs,
      transactions: [
        {
          hash: actTxHash,
          blockNumber: 25n,
          blockHash: actBlockHash,
          transactionIndex: 0,
        },
      ],
    },
  });

  const mockClient = {
    getChainId: async () => CHAIN_ID,
    getBlock: async (args: {
      blockTag?: string;
      blockNumber?: bigint;
      includeTransactions?: boolean;
    }) => {
      const blocks = blockMap() as Record<
        string,
        {
          number: bigint;
          hash: Hex;
          timestamp: bigint;
          transactions: Array<{
            hash: Hex;
            blockNumber: bigint;
            blockHash: Hex;
            transactionIndex: number;
          }>;
        }
      >;
      const block =
        args.blockTag === "safe" ? blocks[String(safeHead)]! : args.blockTag === "latest"
          ? blocks[String(latestHead)]!
          : blocks[String(args.blockNumber)]!;
      return args.includeTransactions
        ? block
        : { ...block, transactions: block.transactions.map((tx) => tx.hash) };
    },
    getCode: async ({ address }: { address: Address }) => {
      const lower = address.toLowerCase();
      if (lower === directory) return dirBytecode;
      if (lower === posts) return postsBytecode;
      if (lower === learningAddr) return lrBytecode;
      if (lower === danceAddr) return dvBytecode;
      return "0x";
    },
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      if (hash.toLowerCase() === regTxHash) {
        return {
          status: "success",
          transactionHash: regTxHash,
          blockNumber: 10n,
          blockHash: regBlockHash,
          transactionIndex: 0,
          logs: [
            makeConfigLog(1n, zeroAddress, rev1Sha, rev1Pin.uri, 10n, regBlockHash, regTxHash, 0),
            makeOriginLog(1n, 10n, regBlockHash, regTxHash, 1),
          ],
        };
      }
      if (hash.toLowerCase() === actTxHash) {
        return {
          status: "success",
          transactionHash: actTxHash,
          blockNumber: 25n,
          blockHash: actBlockHash,
          transactionIndex: 0,
          logs: [
            makeConfigLog(2n, learningAddr, rev2Sha, rev2Uri, 25n, actBlockHash, actTxHash, 0),
            makeOriginLog(2n, 25n, actBlockHash, actTxHash, 1),
            makeDanceAppliedLog(25n, actBlockHash, actTxHash, 2),
          ],
        };
      }
      if (hash.toLowerCase() === secondTxHash && secondReceipt === "reverted")
        return { status: "reverted", transactionHash: secondTxHash, blockNumber: 25n,
          blockHash: actBlockHash, transactionIndex: 1, logs: [] };
      throw new TransactionReceiptNotFoundError({ hash });
    },
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      const all = [
        makeConfigLog(1n, zeroAddress, rev1Sha, rev1Pin.uri, 10n, regBlockHash, regTxHash, 0),
        ...(latestHead >= 25n && rev2Uri
          ? [makeConfigLog(2n, learningAddr, rev2Sha, rev2Uri, 25n, actBlockHash, actTxHash, 0)]
          : []),
      ];
      return all.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock);
    },
    readContract: async (args: {
      address: Address;
      functionName: string;
      blockNumber?: bigint;
      args?: readonly unknown[];
    }) => {
      const rev = (args.blockNumber ?? latestHead) >= 25n && rev2Uri ? 2n : 1n;
      if (args.address.toLowerCase() === directory) {
        switch (args.functionName) {
          case "getCommunity":
            return {
              configurationRevision: rev,
              listed: true,
              listingRevision: 1n,
              configuration: {
                controller,
                publisher,
                operatorPayments: zeroAddress,
                learningRecords: rev === 2n ? learningAddr : zeroAddress,
                sha256Digest: rev === 2n ? rev2Sha : rev1Sha,
                uri: rev === 2n ? rev2Uri : rev1Pin.uri,
              },
            };
          case "getBinding":
            return { communityKey, installationId };
          case "getOrigin":
            return {
              sha256Digest: hashText(origin),
              revision: 1n,
              controllerRevision: 1n,
            };
          case "isDiscoverable":
            return false;
          case "isWeb2Verified":
            return false;
          case "isHnsVerified":
            return false;
          case "getWeb2Verification":
            return [0n, { originHash: ("0x" + "0".repeat(64)) as Hex, observedAt: 0n, validUntil: 0n }] as const;
          case "getHnsAttachment":
            return [0n, { nameHash: ("0x" + "0".repeat(64)) as Hex, observedAt: 0n, validUntil: 0n }] as const;
          case "getWeb2ProofAuthority":
          case "getHnsProofAuthority":
            return [registrar, 1n, 0n] as const;
          case "getWeb2ProofGeneration":
          case "getHnsProofGeneration":
            return 1n;
        }
      }
      if (args.address.toLowerCase() === learningAddr) {
        if (args.functionName === "communityId") return communityId;
        if (args.functionName === "isAdmitted") return true;
      }
      if (args.address.toLowerCase() === danceAddr) {
        if (args.functionName === "communityId") return communityId;
        if (args.functionName === "learningRecords") return learningAddr;
        if (args.functionName === "directory") return directory;
        if (args.functionName === "sourceHash") return expectedSourceHash;
        if (args.functionName === "isAdmitted") return true;
        if (args.functionName === "ownerContext") {
          return [
            1n,
            2n,
            controller,
            controller,
            validFromSaved,
            expiresAtSaved,
          ] as const;
        }
        if (args.functionName === "commandReceipts") {
          const [callerArg, idArg] = (args.args ?? []) as [Address, Hex];
          if (
            callerArg?.toLowerCase() === controller &&
            idArg?.toLowerCase() === commandIdSaved
          ) {
            return [
              commandHashSaved,
              danceOperation.configureOwner,
              controllerResourceId,
              1n,
              actBlockTs,
            ] as const;
          }
          return [
            ("0x" + "0".repeat(64)) as Hex,
            0,
            ("0x" + "0".repeat(64)) as Hex,
            0n,
            0n,
          ] as const;
        }
      }
      throw new Error(`unexpected readContract ${args.address}.${args.functionName}`);
    },
  } as unknown as PublicClient;

  let admissionChecks = 0;
  let hostActivateCalls = 0;
  let runtimeActivateCalls = 0;
  let activatedTxHash: Hex | null = null;

  const { communityId: _c, communityKey: _k, installationId: _i, ...dirDeployment } =
    directoryProfile;

  let registrationMayMove = false;
  let clock = nowSec;
  const openSetup = (directory = dir) =>
    createWeb2ActivationSetup(directory, {
      activation: {
        template,
        chain: {
          client: mockClient,
          send: async (request: Request) => {
            const cid = request.url.split("/ipfs/")[1] ?? "";
            const bytes = ipfsStore.get(cid);
            if (!bytes) return new Response("not found", { status: 404 });
            return new Response(new Uint8Array(bytes), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          },
          now: () => clock,
          maxSafeBlockAgeSeconds: 120n,
          deployment: dirDeployment,
          registrar,
          registrarRevision: 1n,
        },
        registrationMayMove: async () => registrationMayMove,
        activationRecorded: async () => false,
        activate: async (input) => {
          hostActivateCalls++;
          activatedTxHash = input.activationTransactionHash;
          return hashText("lost-hash-activation-digest-1");
        },
      },
      pinConfiguration: async (pin) => {
        rev2Uri = pin.uri;
        rev2Sha = pin.sha256;
        ipfsStore.set(pin.uri.slice("ipfs://".length), pin.bytes);
      },
      checkActivationAdmission: async () => {
        admissionChecks++;
      },
      activateRuntime: async () => {
        runtimeActivateCalls++;
        return { restartElapsedMs: 987 };
      },
      now: () => Number(nowSec),
    });

  const setup = await openSetup();
  await setup.act("activation-prepare", {}, draft);
  const rawSidecar = JSON.parse(
    await readFile(join(dir, "web2-activation-sidecar.json"), "utf8"),
  ) as {
    validFromSeconds: number;
    expiresAtSeconds: number;
    commandId: Hex;
    commandHash: Hex;
    transactionHash: Hex | null;
  };
  assert.equal(rawSidecar.transactionHash, null);
  validFromSaved = BigInt(rawSidecar.validFromSeconds);
  expiresAtSaved = BigInt(rawSidecar.expiresAtSeconds);
  commandIdSaved = rawSidecar.commandId;
  commandHashSaved = rawSidecar.commandHash;

  // Canonical atomic 2-call activation settled on-chain at block 25,
  // while the browser lost its reply before activation-confirm could run.
  latestHead = 25n;
  const restarted = await openSetup();
  assert.equal(restarted.snapshot()?.transactionHash, null);
  assert.equal(restarted.snapshot()?.live, false);

  const changedDraft = {
    ...draft,
    configuration: {
      ...draft.configuration,
      app: { ...draft.configuration.app, label: "Renamed Lost Hash Community" },
    },
  };
  await assert.rejects(
    () =>
      restarted.act(
        "activation-confirm",
        {
          transactionHash: actTxHash,
          requestDigest: restarted.snapshot()!.requestDigest,
        },
        changedDraft,
      ),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.code === "web2_activation_sidecar_changed" &&
      err.status === 409,
  );
  await assert.rejects(
    () => restarted.act("activation-reconcile", {}, changedDraft),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.code === "web2_activation_sidecar_changed" &&
      err.status === 409,
  );
  assert.equal(restarted.snapshot()?.transactionHash, null);
  assert.equal(restarted.snapshot()?.live, false);

  // The newest block is ahead of this server's clock. That is not "none yet",
  // which would offer the approval once more.
  clock = actBlockTs - 1n;
  await assert.rejects(restarted.act("activation-reconcile", {}, draft), {
    code: "web2_server_clock_behind", status: 503,
  });
  clock = nowSec;
  await assert.rejects(restarted.act("activation-reconcile", {}, draft), {
    code: "web2_activation_safe_block_pending", status: 503,
  });
  assert.equal(restarted.snapshot()?.transactionHash, null);
  assert.equal(restarted.snapshot()?.live, false);
  assert.equal(hostActivateCalls, 0);
  assert.equal(runtimeActivateCalls, 0);

  safeHead = latestHead;
  // Setup recorded the registration in another block than the chain has now.
  const recorded = (blockNumber: string, blockHash: Hex) => ({ ...draft, enrollment: { ...draft.enrollment,
    operations: draft.enrollment.operations.map((op) =>
      ({ ...op, receipt: { transactionHash: regTxHash, blockNumber, blockHash } })) } });
  const replaced = recorded("10", hashText("replaced-block-10"));
  // Evidence recorded at safe is final.
  await assert.rejects(restarted.act("activation-reconcile", {}, replaced), {
    code: "web2_activation_configuration_mismatch", status: 409,
  });
  registrationMayMove = true;
  // A recorded block that is still there, or a height the endpoint cannot
  // answer, does not show that the block was replaced.
  for (const unproven of [recorded("12", safe12Hash), recorded("11", hashText("unknown-block-11"))])
    await assert.rejects(restarted.act("activation-reconcile", {}, unproven), {
      code: "install_chain_reorganized", status: 503,
    });
  assert.equal(restarted.snapshot()?.live, false);
  assert.equal(hostActivateCalls, 0);
  const movedDir = await mkdtemp(join(tmpdir(), "web2-moved-registration-"));
  t.after(() => rm(movedDir, { recursive: true, force: true }));
  await cp(join(dir, "web2-activation-sidecar.json"), join(movedDir, "web2-activation-sidecar.json"));
  const moved = await openSetup(movedDir);
  await moved.act("activation-reconcile", {}, replaced);
  assert.equal(moved.snapshot()?.live, true);
  assert.equal(moved.snapshot()?.transactionHash, actTxHash);
  registrationMayMove = false;

  // The recorded approval fails, or never lands, because an earlier one worked.
  // Setup finishes with the one that worked.
  const second = async () => {
    const at = await mkdtemp(join(tmpdir(), "web2-second-approval-"));
    t.after(() => rm(at, { recursive: true, force: true }));
    await cp(join(dir, "web2-activation-sidecar.json"), join(at, "web2-activation-sidecar.json"));
    const opened = await openSetup(at);
    return { at, opened, confirm: () => opened.act("activation-confirm",
      { transactionHash: secondTxHash, requestDigest: opened.snapshot()!.requestDigest }, draft) };
  };
  for (const outcome of ["reverted", "missing"] as const) {
    secondReceipt = outcome;
    activatedTxHash = null;
    hostActivateCalls = 0;
    safeHead = 12n;
    const { at, opened, confirm } = await second();
    await confirm();
    assert.equal(opened.snapshot()?.transactionHash, secondTxHash);
    assert.equal(opened.snapshot()?.waitingForSafeBlock, true);
    assert.equal(hostActivateCalls, 0);
    safeHead = latestHead;
    // Also after a restart.
    const later = await openSetup(at);
    await later.act("activation-reconcile", {}, draft);
    assert.equal(later.snapshot()?.live, true);
    assert.equal(later.snapshot()?.transactionHash, actTxHash);
    assert.equal(activatedTxHash, actTxHash);
    assert.equal(hostActivateCalls, 1);
  }

  // Revision 2 holds something else: setup stops, says so and changes nothing.
  const approvedPin = { uri: rev2Uri, sha: rev2Sha };
  const otherConfig = { ...JSON.parse(new TextDecoder().decode(ipfsStore.get(rev2Uri.slice("ipfs://".length))!)),
    app: { label: "Another name", origin } };
  const otherBytes = new TextEncoder().encode(canonical(otherConfig));
  const otherPin = await preparePin(otherBytes, "application/json");
  ipfsStore.set(otherPin.uri.slice("ipfs://".length), otherBytes);
  rev2Uri = otherPin.uri;
  rev2Sha = hashJson(otherConfig);
  hostActivateCalls = 0;
  for (const outcome of ["reverted", "missing"] as const) {
    secondReceipt = outcome;
    const { opened, confirm } = await second();
    for (const attempt of [confirm, () => opened.act("activation-reconcile", {}, draft)])
      await assert.rejects(attempt, { code: "web2_activation_configuration_mismatch", status: 409 });
    assert.equal(opened.snapshot()?.transactionHash, secondTxHash);
    assert.equal(opened.snapshot()?.live, false);
  }
  assert.equal(hostActivateCalls, 0);
  rev2Uri = approvedPin.uri;
  rev2Sha = approvedPin.sha;
  admissionChecks = hostActivateCalls = runtimeActivateCalls = 0;

  await restarted.act("activation-reconcile", {}, draft);

  const liveSnap = restarted.snapshot()!;
  assert.equal(liveSnap.transactionHash, actTxHash);
  assert.equal(liveSnap.confirmedOnChain, true);
  assert.equal(liveSnap.pending, false);
  assert.equal(liveSnap.waitingForSafeBlock, false);
  assert.equal(liveSnap.live, true);
  assert.equal(liveSnap.restartElapsedMs, 987);
  assert.equal(activatedTxHash, actTxHash);
  assert.equal(admissionChecks, 1);
  assert.equal(hostActivateCalls, 1);
  assert.equal(runtimeActivateCalls, 1);

  const persisted = JSON.parse(
    await readFile(join(dir, "web2-activation-sidecar.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(Object.keys(persisted).length, 18);
  assert.equal(persisted.transactionHash, actTxHash);
  assert.equal(persisted.confirmedOnChain, true);
  assert.equal(persisted.live, true);

  // Idempotent replay after recovery performs zero duplicate host/runtime calls,
  // including when post-live draft metadata changes while the three IDs match.
  await restarted.act("activation-reconcile", {}, draft);
  await restarted.act("activation-confirm", {}, changedDraft);
  await restarted.act(
    "activation-confirm",
    { transactionHash: actTxHash, requestDigest: liveSnap.requestDigest },
    changedDraft,
  );
  await restarted.act("activation-reconcile", {}, changedDraft);
  assert.equal(admissionChecks, 1);
  assert.equal(hostActivateCalls, 1);
  assert.equal(runtimeActivateCalls, 1);
});

test("activation-reconcile with lost transactionHash fails closed on rev-1, missing/ambiguous dual activation, tamper, and deployment mismatch without mutating sidecar", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "pirate-wizard-act-lost-refusal-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const CHAIN_ID = 6343;
  const directory = "0x1111111111111111111111111111111111111111" as Address;
  const posts = "0x2222222222222222222222222222222222222222" as Address;
  const learningAddr = "0x3333333333333333333333333333333333333333" as Address;
  const danceAddr = "0x4444444444444444444444444444444444444444" as Address;
  const captureAddr = "0x5555555555555555555555555555555555555555" as Address;
  const controller = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8" as Address;
  const publisher = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc" as Address;
  const registrar = "0x90f79bf6eb2c4f870365e785982e1f101e93b906" as Address;
  const communityKey = ("0x" + "5".repeat(64)) as Hex;
  const installationId = ("0x" + "6".repeat(64)) as Hex;
  const communityId = directoryInstanceId(CHAIN_ID, communityKey);
  const origin = "https://lost-hash-refusal.example";
  const dirBytecode = directoryV3Runtime;
  const dirCodeHash = directoryV3Build.runtimeCodeHash;
  const postsBytecode = "0x601160005260206000f3" as Hex;
  const postsCodeHash = keccak256(postsBytecode);
  const lrBytecode = "0x601260005260206000f3" as Hex;
  const lrCodeHash = keccak256(lrBytecode);
  const dvBytecode = "0x601360005260206000f3" as Hex;
  const dvCodeHash = keccak256(dvBytecode);

  const configRev1 = {
    schema: "pirate.community-config/4" as const,
    chainId: CHAIN_ID,
    directory,
    communityKey,
    communityId,
    installationId,
    controller,
    publisher,
    configurationRevision: 1,
    postsContract: posts,
    operatorPayments: zeroAddress,
    learningRecords: zeroAddress,
    app: { label: "Lost Hash Refusal", origin },
    feed: { signingKeyId: "pub-1", endpoint: `${origin}/api/feed` },
    policies: {
      admission: {
        version: UNREGISTERED_OWNER_POLICY_VERSION,
        sha256: UNREGISTERED_OWNER_POLICY_HASH,
      },
      moderationSigner: publisher,
    },
    publisherRevocations: [],
  };
  const rev1Bytes = new TextEncoder().encode(canonical(configRev1));
  const rev1Pin = await preparePin(rev1Bytes, "application/json");
  const rev1Sha = hashJson(configRev1);

  // Alternate rev-2 document with a different label (valid schema, wrong commitment).
  const altRev2Config = {
    ...configRev1,
    configurationRevision: 2,
    learningRecords: learningAddr,
    app: { label: "Tampered Rev2 Label", origin },
  };
  const altRev2Bytes = new TextEncoder().encode(canonical(altRev2Config));
  const altRev2Pin = await preparePin(altRev2Bytes, "application/json");
  const altRev2Sha = hashJson(altRev2Config);

  const directoryProfile = web2ProfileDocument({
    schema: "pirate.web2-directory/3",
    chainId: CHAIN_ID,
    directory,
    directoryCodeHash: dirCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: "a".repeat(40),
    deploymentBlock: 1n,
    communityKey,
    communityId,
    installationId,
  });

  const regTxHash = hashText("refusal-reg-tx-1");
  const regBlockHash = hashText("refusal-block-10");
  const actTxHash = hashText("refusal-act-tx-1");
  const actTxHash2 = hashText("refusal-act-tx-2");
  const actBlockHash = hashText("refusal-block-25");
  const safe12Hash = hashText("refusal-block-12");
  const nowSec = 1_796_000_100n;
  const actBlockTs = nowSec - 5n;

  const draft = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1",
    name: "Lost Hash Refusal",
    origin,
    deployment: {
      schema: "pirate.community-deployment/2",
      name: "Lost Hash Refusal",
      origin,
      planId: "c".repeat(64),
      postingPeriod: "weekly-v1",
      rpcUrl: "https://rpc.example",
      ipfsGateways: ["https://ipfs.example"],
      managedOrigin: "https://managed.example",
      posts: {
        address: posts,
        runtimeCodeHash: postsCodeHash,
        deploymentBlock: "1",
      },
      freshness: { maxSafeBlockAgeSeconds: "120" },
      directoryProfile,
    },
    enrollment: {
      schema: "pirate.hosted-enrollment-status/1",
      enrollmentId: hashText("enroll-lost-refusal-1"),
      communityId,
      installationId,
      profile: directoryProfile,
      configurationUri: rev1Pin.uri,
      operations: [
        {
          kind: "registration",
          state: "consumed",
          transactionHash: regTxHash,
          receipt: {
            transactionHash: regTxHash,
            blockNumber: "10",
            blockHash: regBlockHash,
          },
        },
      ],
    },
    configuration: configRev1,
  });

  const danceDomain = { chainId: 6343n, verifier: danceAddr, communityId };
  const dancePin = {
    directory,
    directoryRuntimeHash: dirCodeHash,
    learningRecords: learningAddr,
    learningRecordsRuntimeHash: lrCodeHash,
    posts,
    postsRuntimeHash: postsCodeHash,
    executionRule: keccak256(stringToHex("directory-current-publisher/1")),
    deploymentBlock: 10n,
    runtimeCodeHash: dvCodeHash,
  };
  const expectedSourceHash = danceSourceHash(danceDomain, dancePin);

  const template: Web2PrivatePracticePolicySelection = {
    schema: "pirate.web2-private-practice-policy/1",
    learning: {
      study: true,
      karaoke: true,
      contract: learningAddr,
      releaseHash: digest({ release: "lost-refusal-test" }),
      speechAdmission: {
        keyGeneration: "gen-1",
        dailyUnits: 50,
        websiteStudyReservedUnits: 10,
        telegramTrialUnits: 0,
      },
      speechBudget: { service: "operator", className: "SpeechBudget" },
      karaokeOperator: {
        service: "operator",
        stateRoot: "/tmp/operator",
        address: controller,
        issuerAddress: publisher,
        communityAddress: controller,
        paymentChainId: CHAIN_ID,
        signatureChainId: CHAIN_ID,
        paymentToken: "0x0000000000000000000000000000000000000001" as Address,
        rpcUrl: "https://rpc.example",
        signerKeyFile: "/tmp/karaoke.key",
        operatorKeyFile: "/tmp/operator.key",
        quoteValidFrom: 1_700_000_000,
        quoteValidUntil: 2_000_000_000,
      },
    },
    dance: {
      policy: {
        version: "pirate.dance-private-policy/2",
        configurationRevision: 2,
        rulesEpoch: 0,
        mediaEpoch: 0,
        captureTtlMs: 600_000,
        consent: {
          version: "private-review-v2",
          termsHash: hashText("Private practice terms."),
          publicityPolicyHash: hashText("unit-publicity/2"),
          text: "Private practice terms.",
          admission: "admitted",
        },
        rulesDocument: "private-rules-v2",
        rubricText: "Stay on rhythm.",
        mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
      },
      source: {
        schema: "pirate.dance-canonical-source/2" as const,
        domain: { chainId: "6343", verifier: danceAddr, communityId },
        pin: { ...dancePin, deploymentBlock: "10" },
        sourceHash: expectedSourceHash,
        capturePolicy: captureAddr,
        capturePolicyRuntimeHash: hashText("cp-runtime"),
      },
      rendererService: "dance-renderer",
      rendererStateRoot: "/tmp/dance-renderer",
      publisherKeyFile: "/tmp/dance-pub.key",
    },
  };

  const ipfsStore = new Map<string, Uint8Array>([
    [rev1Pin.uri.slice("ipfs://".length), rev1Bytes],
    [altRev2Pin.uri.slice("ipfs://".length), altRev2Bytes],
  ]);

  let latestHead = 12n, safeHead = 12n;
  let rev2Uri = "";
  let rev2Sha: Hex = ("0x" + "0".repeat(64)) as Hex;
  let validFromSaved = 0n;
  let expiresAtSaved = 0n;
  let commandIdSaved: Hex = ("0x" + "0".repeat(64)) as Hex;
  let commandHashSaved: Hex = ("0x" + "0".repeat(64)) as Hex;
  const controllerResourceId = ("0x" + "0".repeat(24) + controller.slice(2)) as Hex;

  // Fault injection toggles for negative/ambiguity cases.
  let omitDanceEvent = false;
  let duplicateDanceEvent = false;
  let wrongOwnerExpiry = false;
  let wrongCommandReceiptHash = false;
  let omitCanonicalTx = false;
  let duplicateRev2Log = false;
  let wrongDanceBytecode = false;
  let wrongDanceSourceHash = false;
  let useAltRev2Config = false;
  let failHostActivate = false;

  const resetFaults = () => {
    omitDanceEvent = false;
    duplicateDanceEvent = false;
    wrongOwnerExpiry = false;
    wrongCommandReceiptHash = false;
    omitCanonicalTx = false;
    duplicateRev2Log = false;
    wrongDanceBytecode = false;
    wrongDanceSourceHash = false;
    useAltRev2Config = false;
    failHostActivate = false;
  };

  const makeConfigLog = (
    revision: bigint,
    learningRecords: Address,
    sha256Digest: Hex,
    uri: string,
    blockNumber: bigint,
    blockHash: Hex,
    transactionHash: Hex,
    logIndex: number,
  ) => {
    const eventAbi = directoryV3Abi.find(
      (item) => item.type === "event" && item.name === "ConfigurationPublished",
    )!;
    const topics = encodeEventTopics({
      abi: directoryV3Abi,
      eventName: "ConfigurationPublished",
      args: { communityId },
    });
    const nonIndexed = eventAbi.inputs.filter((i) => !i.indexed);
    const data = encodeAbiParameters(nonIndexed, [
      revision,
      controller,
      publisher,
      zeroAddress,
      learningRecords,
      sha256Digest,
      uri,
    ]);
    return {
      address: directory,
      topics,
      data,
      blockNumber,
      blockHash,
      transactionHash,
      logIndex,
      removed: false,
      args: {
        communityId,
        revision,
        controller,
        publisher,
        operatorPayments: zeroAddress,
        learningRecords,
        sha256Digest,
        uri,
      },
    };
  };

  const makeOriginLog = (
    configurationRevision: bigint,
    blockNumber: bigint,
    blockHash: Hex,
    transactionHash: Hex,
    logIndex: number,
  ) => {
    const eventAbi = directoryV3Abi.find(
      (item) => item.type === "event" && item.name === "OriginConfigured",
    )!;
    const topics = encodeEventTopics({
      abi: directoryV3Abi,
      eventName: "OriginConfigured",
      args: { communityId },
    });
    const nonIndexed = eventAbi.inputs.filter((i) => !i.indexed);
    const data = encodeAbiParameters(nonIndexed, [
      configurationRevision,
      {
        sha256Digest: hashText(origin),
        revision: 1n,
        controllerRevision: 1n,
      },
    ]);
    return {
      address: directory,
      topics,
      data,
      blockNumber,
      blockHash,
      transactionHash,
      logIndex,
      removed: false,
    };
  };

  const makeDanceAppliedLog = (
    blockNumber: bigint,
    blockHash: Hex,
    transactionHash: Hex,
    logIndex: number,
  ) => {
    const eventAbi = danceVerdictsAbi.find(
      (item) => item.type === "event" && item.name === "CommandAppliedV2",
    )!;
    const topics = encodeEventTopics({
      abi: danceVerdictsAbi,
      eventName: "CommandAppliedV2",
      args: {
        caller: controller,
        commandId: commandIdSaved,
        operation: danceOperation.configureOwner,
      },
    });
    const nonIndexed = eventAbi.inputs.filter((i) => !i.indexed);
    const data = encodeAbiParameters(nonIndexed, [
      commandHashSaved,
      controllerResourceId,
      1n,
      actBlockTs,
    ]);
    return {
      address: danceAddr,
      topics,
      data,
      blockNumber,
      blockHash,
      transactionHash,
      logIndex,
      removed: false,
    };
  };

  const currentRev2Sha = () => (useAltRev2Config ? altRev2Sha : rev2Sha);
  const currentRev2Uri = () => (useAltRev2Config ? altRev2Pin.uri : rev2Uri);

  const blockMap = () => ({
    "10": {
      number: 10n,
      hash: regBlockHash,
      timestamp: nowSec - 60n,
      transactions: [
        {
          hash: regTxHash,
          blockNumber: 10n,
          blockHash: regBlockHash,
          transactionIndex: 0,
        },
      ],
    },
    "12": {
      number: 12n,
      hash: safe12Hash,
      timestamp: nowSec - 30n,
      transactions: [],
    },
    "25": {
      number: 25n,
      hash: actBlockHash,
      timestamp: actBlockTs,
      transactions: omitCanonicalTx
        ? []
        : [
            {
              hash: actTxHash,
              blockNumber: 25n,
              blockHash: actBlockHash,
              transactionIndex: 0,
            },
          ],
    },
  });

  const mockClient = {
    getChainId: async () => CHAIN_ID,
    getBlock: async (args: {
      blockTag?: string;
      blockNumber?: bigint;
      includeTransactions?: boolean;
    }) => {
      const blocks = blockMap() as Record<
        string,
        {
          number: bigint;
          hash: Hex;
          timestamp: bigint;
          transactions: Array<{
            hash: Hex;
            blockNumber: bigint;
            blockHash: Hex;
            transactionIndex: number;
          }>;
        }
      >;
      const block =
        args.blockTag === "safe" ? blocks[String(safeHead)]! : args.blockTag === "latest"
          ? blocks[String(latestHead)]!
          : blocks[String(args.blockNumber)]!;
      return args.includeTransactions
        ? block
        : { ...block, transactions: block.transactions.map((tx) => tx.hash) };
    },
    getCode: async ({ address }: { address: Address }) => {
      const lower = address.toLowerCase();
      if (lower === directory) return dirBytecode;
      if (lower === posts) return postsBytecode;
      if (lower === learningAddr) return lrBytecode;
      if (lower === danceAddr) {
        return wrongDanceBytecode ? ("0x60ff60005260206000f3" as Hex) : dvBytecode;
      }
      return "0x";
    },
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      if (hash.toLowerCase() === regTxHash) {
        return {
          status: "success",
          transactionHash: regTxHash,
          blockNumber: 10n,
          blockHash: regBlockHash,
          transactionIndex: 0,
          logs: [
            makeConfigLog(1n, zeroAddress, rev1Sha, rev1Pin.uri, 10n, regBlockHash, regTxHash, 0),
            makeOriginLog(1n, 10n, regBlockHash, regTxHash, 1),
          ],
        };
      }
      if (hash.toLowerCase() === actTxHash) {
        return {
          status: "success",
          transactionHash: actTxHash,
          blockNumber: 25n,
          blockHash: actBlockHash,
          transactionIndex: 0,
          logs: [
            makeConfigLog(
              2n,
              learningAddr,
              currentRev2Sha(),
              currentRev2Uri(),
              25n,
              actBlockHash,
              actTxHash,
              0,
            ),
            makeOriginLog(2n, 25n, actBlockHash, actTxHash, 1),
            ...(omitDanceEvent
              ? []
              : [makeDanceAppliedLog(25n, actBlockHash, actTxHash, 2)]),
            ...(duplicateDanceEvent
              ? [makeDanceAppliedLog(25n, actBlockHash, actTxHash, 3)]
              : []),
          ],
        };
      }
      throw new TransactionReceiptNotFoundError({ hash });
    },
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      const all = [
        makeConfigLog(1n, zeroAddress, rev1Sha, rev1Pin.uri, 10n, regBlockHash, regTxHash, 0),
        ...(latestHead >= 25n && rev2Uri
          ? [
              makeConfigLog(
                2n,
                learningAddr,
                currentRev2Sha(),
                currentRev2Uri(),
                25n,
                actBlockHash,
                actTxHash,
                0,
              ),
              ...(duplicateRev2Log
                ? [
                    makeConfigLog(
                      2n,
                      learningAddr,
                      currentRev2Sha(),
                      currentRev2Uri(),
                      25n,
                      actBlockHash,
                      actTxHash2,
                      5,
                    ),
                  ]
                : []),
            ]
          : []),
      ];
      return all.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock);
    },
    readContract: async (args: {
      address: Address;
      functionName: string;
      blockNumber?: bigint;
      args?: readonly unknown[];
    }) => {
      const rev = (args.blockNumber ?? latestHead) >= 25n && rev2Uri ? 2n : 1n;
      if (args.address.toLowerCase() === directory) {
        switch (args.functionName) {
          case "getCommunity":
            return {
              configurationRevision: rev,
              listed: true,
              listingRevision: 1n,
              configuration: {
                controller,
                publisher,
                operatorPayments: zeroAddress,
                learningRecords: rev === 2n ? learningAddr : zeroAddress,
                sha256Digest: rev === 2n ? currentRev2Sha() : rev1Sha,
                uri: rev === 2n ? currentRev2Uri() : rev1Pin.uri,
              },
            };
          case "getBinding":
            return { communityKey, installationId };
          case "getOrigin":
            return {
              sha256Digest: hashText(origin),
              revision: 1n,
              controllerRevision: 1n,
            };
          case "isDiscoverable":
            return false;
          case "isWeb2Verified":
            return false;
          case "isHnsVerified":
            return false;
          case "getWeb2Verification":
            return [0n, { originHash: ("0x" + "0".repeat(64)) as Hex, observedAt: 0n, validUntil: 0n }] as const;
          case "getHnsAttachment":
            return [0n, { nameHash: ("0x" + "0".repeat(64)) as Hex, observedAt: 0n, validUntil: 0n }] as const;
          case "getWeb2ProofAuthority":
          case "getHnsProofAuthority":
            return [registrar, 1n, 0n] as const;
          case "getWeb2ProofGeneration":
          case "getHnsProofGeneration":
            return 1n;
        }
      }
      if (args.address.toLowerCase() === learningAddr) {
        if (args.functionName === "communityId") return communityId;
        if (args.functionName === "isAdmitted") return true;
      }
      if (args.address.toLowerCase() === danceAddr) {
        if (args.functionName === "communityId") return communityId;
        if (args.functionName === "learningRecords") return learningAddr;
        if (args.functionName === "directory") return directory;
        if (args.functionName === "sourceHash") {
          return wrongDanceSourceHash ? hashText("wrong-source-hash") : expectedSourceHash;
        }
        if (args.functionName === "isAdmitted") return true;
        if (args.functionName === "ownerContext") {
          return [
            1n,
            2n,
            controller,
            controller,
            validFromSaved,
            wrongOwnerExpiry ? expiresAtSaved - 1n : expiresAtSaved,
          ] as const;
        }
        if (args.functionName === "commandReceipts") {
          return [
            wrongCommandReceiptHash ? hashText("wrong-cmd-hash") : commandHashSaved,
            danceOperation.configureOwner,
            controllerResourceId,
            1n,
            actBlockTs,
          ] as const;
        }
      }
      throw new Error(`unexpected readContract ${args.address}.${args.functionName}`);
    },
  } as unknown as PublicClient;

  let hostActivateCalls = 0;
  let runtimeActivateCalls = 0;

  const { communityId: _c, communityKey: _k, installationId: _i, ...dirDeployment } =
    directoryProfile;

  const openSetup = (deploymentOverride = dirDeployment) =>
    createWeb2ActivationSetup(dir, {
      activation: {
        template,
        chain: {
          client: mockClient,
          send: async (request: Request) => {
            const cid = request.url.split("/ipfs/")[1] ?? "";
            const bytes = ipfsStore.get(cid);
            if (!bytes) return new Response("not found", { status: 404 });
            return new Response(new Uint8Array(bytes), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          },
          now: () => nowSec,
          maxSafeBlockAgeSeconds: 120n,
          deployment: deploymentOverride,
          registrar,
          registrarRevision: 1n,
        },
        activate: async () => {
          hostActivateCalls++;
          if (failHostActivate) {
            throw new CommunityError("web2_private_practice_activation_plan_missing", 409);
          }
          return hashText("refusal-activation-digest-1");
        },
      },
      pinConfiguration: async (pin) => {
        rev2Uri = pin.uri;
        rev2Sha = pin.sha256;
        ipfsStore.set(pin.uri.slice("ipfs://".length), pin.bytes);
      },
      activateRuntime: async () => {
        runtimeActivateCalls++;
        return { restartElapsedMs: 456 };
      },
      now: () => Number(nowSec),
    });

  const setup = await openSetup();
  const sidecarPath = join(dir, "web2-activation-sidecar.json");
  // A replaced deployment block leaves other Dance code at the same address.
  // The owner must not be asked to approve it.
  wrongDanceBytecode = true;
  await assert.rejects(setup.act("activation-prepare", {}, draft), {
    code: "web2_activation_contracts_not_deployed", status: 409,
  });
  await assert.rejects(readFile(sidecarPath), { code: "ENOENT" });
  wrongDanceBytecode = false;
  await setup.act("activation-prepare", {}, draft);
  const cleanSidecarText = await readFile(sidecarPath, "utf8");
  const cleanSidecar = JSON.parse(cleanSidecarText) as {
    validFromSeconds: number;
    expiresAtSeconds: number;
    commandId: Hex;
    commandHash: Hex;
    transactionHash: Hex | null;
  };
  validFromSaved = BigInt(cleanSidecar.validFromSeconds);
  expiresAtSaved = BigInt(cleanSidecar.expiresAtSeconds);
  commandIdSaved = cleanSidecar.commandId;
  commandHashSaved = cleanSidecar.commandHash;

  const assertSidecarUnmutated = async () => {
    const onDisk = JSON.parse(await readFile(sidecarPath, "utf8")) as {
      transactionHash: Hex | null;
      confirmedOnChain: boolean;
      activationPending: boolean;
      live: boolean;
    };
    assert.equal(onDisk.transactionHash, null);
    assert.equal(onDisk.confirmedOnChain, false);
    assert.equal(onDisk.activationPending, false);
    assert.equal(onDisk.live, false);
    assert.equal(hostActivateCalls, 0);
    assert.equal(runtimeActivateCalls, 0);
  };

  // 1. Chain still at rev 1 at the current head -> 409 web2_activation_transaction_required.
  await assert.rejects(
    () => setup.act("activation-reconcile", {}, draft),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.status === 409 &&
      err.code === "web2_activation_transaction_required",
  );
  await assertSidecarUnmutated();

  // The negative cases inspect the final transaction and its effects.
  safeHead = latestHead = 25n;

  // 2. Missing CommandAppliedV2 in rev-2 receipt (non-atomic / split tx).
  resetFaults();
  omitDanceEvent = true;
  await assert.rejects(
    () => setup.act("activation-reconcile", {}, draft),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.status === 409 &&
      err.code === "web2_activation_onchain_effect_incomplete",
  );
  await assertSidecarUnmutated();

  // 3. Duplicate CommandAppliedV2 logs in rev-2 receipt (ambiguity).
  resetFaults();
  duplicateDanceEvent = true;
  await assert.rejects(
    () => setup.act("activation-reconcile", {}, draft),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.status === 409 &&
      err.code === "web2_activation_onchain_effect_incomplete",
  );
  await assertSidecarUnmutated();

  // 4. Mismatched DanceVerdictsV2.ownerContext window.
  resetFaults();
  wrongOwnerExpiry = true;
  await assert.rejects(
    () => setup.act("activation-reconcile", {}, draft),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.status === 409 &&
      err.code === "web2_activation_onchain_effect_incomplete",
  );
  await assertSidecarUnmutated();

  // 5. Mismatched DanceVerdictsV2.commandReceipts commandHash.
  resetFaults();
  wrongCommandReceiptHash = true;
  await assert.rejects(
    () => setup.act("activation-reconcile", {}, draft),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.status === 409 &&
      err.code === "web2_activation_onchain_effect_incomplete",
  );
  await assertSidecarUnmutated();

  // 6. Spoofed receipt absent from canonical block transactions.
  resetFaults();
  omitCanonicalTx = true;
  await assert.rejects(
    () => setup.act("activation-reconcile", {}, draft),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.status === 503 &&
      err.code === "canonical_transaction_missing",
  );
  await assertSidecarUnmutated();

  // 7. Ambiguous duplicate rev-2 ConfigurationPublished logs from RPC.
  resetFaults();
  duplicateRev2Log = true;
  await assert.rejects(
    () => setup.act("activation-reconcile", {}, draft),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.status === 503 &&
      err.code === "configuration_history_conflict",
  );
  await assertSidecarUnmutated();

  // 8. Tampered DanceVerdictsV2 runtime bytecode hash.
  resetFaults();
  wrongDanceBytecode = true;
  await assert.rejects(
    () => setup.act("activation-reconcile", {}, draft),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.status === 409 &&
      err.code === "web2_activation_contracts_not_deployed",
  );
  await assertSidecarUnmutated();

  // 9. Mismatched DanceVerdictsV2.sourceHash() on-chain.
  resetFaults();
  wrongDanceSourceHash = true;
  await assert.rejects(
    () => setup.act("activation-reconcile", {}, draft),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.status === 409 &&
      err.code === "web2_activation_onchain_effect_incomplete",
  );
  await assertSidecarUnmutated();

  // 10. Mismatched rev-2 configuration document/URI on-chain.
  resetFaults();
  useAltRev2Config = true;
  await assert.rejects(
    () => setup.act("activation-reconcile", {}, draft),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.status === 409 &&
      err.code === "web2_activation_configuration_mismatch",
  );
  await assertSidecarUnmutated();

  // 11. Unadmitted deployment (chain.deployment disagrees with draft profile).
  resetFaults();
  const wrongDeploySetup = await openSetup({
    ...dirDeployment,
    deploymentBlock: "99",
  });
  await assert.rejects(
    () => wrongDeploySetup.act("activation-reconcile", {}, draft),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.status === 409 &&
      err.code === "web2_activation_template_mismatch",
  );
  await assertSidecarUnmutated();

  // 12. Tampered sidecar original commitment on disk -> 409 web2_activation_sidecar_changed.
  await writeFile(
    sidecarPath,
    canonical({
      ...cleanSidecar,
      commandId: hashText("tampered-command-id"),
    }) + "\n",
    { mode: 0o600 },
  );
  const tamperedSetup = await openSetup();
  await assert.rejects(
    () => tamperedSetup.act("activation-reconcile", {}, draft),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.status === 409 &&
      err.code === "web2_activation_sidecar_changed",
  );
  assert.equal(hostActivateCalls, 0);
  assert.equal(runtimeActivateCalls, 0);

  // Restore exact clean sidecar.
  await writeFile(sidecarPath, cleanSidecarText, { mode: 0o600 });

  // 13. Host activation failure after verified recovery persists verified txHash
  //     and retries cleanly to live: true without a second signature.
  resetFaults();
  failHostActivate = true;
  const hostFailSetup = await openSetup();
  await assert.rejects(
    () => hostFailSetup.act("activation-reconcile", {}, draft),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.status === 409 &&
      err.code === "web2_private_practice_activation_plan_missing",
  );
  assert.equal(hostFailSetup.snapshot()?.transactionHash, actTxHash);
  assert.equal(hostFailSetup.snapshot()?.confirmedOnChain, true);
  assert.equal(hostFailSetup.snapshot()?.pending, true);
  assert.equal(hostFailSetup.snapshot()?.live, false);
  assert.equal(hostActivateCalls, 1);
  assert.equal(runtimeActivateCalls, 0);

  failHostActivate = false;
  const retrySetup = await openSetup();
  await retrySetup.act("activation-reconcile", {}, draft);
  assert.equal(retrySetup.snapshot()?.transactionHash, actTxHash);
  assert.equal(retrySetup.snapshot()?.confirmedOnChain, true);
  assert.equal(retrySetup.snapshot()?.pending, false);
  assert.equal(retrySetup.snapshot()?.live, true);
  assert.equal(retrySetup.snapshot()?.restartElapsedMs, 456);
  assert.equal(hostActivateCalls, 2);
  assert.equal(runtimeActivateCalls, 1);
});
