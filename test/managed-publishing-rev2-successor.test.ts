import assert from "node:assert/strict";
import test from "node:test";
import { managedServicesFixture } from "./fixtures/managed-first-song-services.ts";
import { hashText } from "../packages/community/common.ts";
import { readPinnedManagedCommunity } from "../services/shared-recognition-configuration.ts";
import {
  managedPublishingConfiguration,
  type ManagedPublishingConfiguration,
} from "../packages/release/managed-publishing-admission.ts";

test("an included first registration permits managed setup but cannot fund work before safe", async () => {
  const f = await managedServicesFixture({ typedOwnerAuthorization: true });
  try {
    await f.chain.holdSafe(0n);
    const prepared = await f.prepare();
    assert.equal(prepared.status, 200, await prepared.clone().text());
    assert.equal((await f.attach()).status, 200);
    assert.equal((await f.ownerRequest()).status, 200);
    const original = { operationId: "hold-included", requestHash: hashText("hold-included"), asset: "pin_adds" as const, requested: "1" };
    await assert.rejects(f.admissionGate().reservationCondition(
      f.registration.grant, original,
    ), /managed_registration_not_safe/);
    assert.equal(f.providerEffects().uploads, 0);
    assert.equal(f.pinAdds(), 0);
    f.chain.releaseSafe();
    assert.ok(await f.admissionGate().reservationCondition(f.registration.grant, original));
    assert.equal((await f.ownerRequest()).status, 200);
  } finally {
    await f.close();
  }
});

test("only a safe head known to be behind the registration lets managed setup read the current head", async (t) => {
  const f = await managedServicesFixture({ typedOwnerAuthorization: true });
  try {
    const { chain, registration } = f;
    const read = () => readPinnedManagedCommunity(registration, { initialSetup: true });
    const registered = (await chain.client.getTransactionReceipt({ hash: chain.original.transactionHash })).blockNumber;
    assert.ok(registered > chain.profile.deploymentBlock, "fixture registration must be after deploymentBlock");
    await chain.holdSafe(registered - 1n);
    const beforeLogs = chain.logSearches.length;
    assert.equal((await read()).configurationRevision, 1);
    const provisionalLogs = chain.logSearches.slice(beforeLogs);
    assert.ok(
      provisionalLogs.length > 0 && provisionalLogs.every((from) => from === registered),
      `provisional managed read must anchor eth_getLogs at registration block ${registered}, got ${provisionalLogs}`,
    );

    chain.safeUnavailable(true);
    await assert.rejects(read(), /safe block not found/);
    assert.equal((await f.prepare()).ok, false);
    chain.safeUnavailable(false);

    // The safe head covers the registration but stopped moving, while the
    // current head stays fresh.
    await chain.holdSafe(registered);
    const later = Math.floor(Date.now() / 1000) + 3600;
    await chain.rpc("evm_setNextBlockTimestamp", [later]);
    await chain.rpc("evm_mine");
    t.mock.method(Date, "now", () => (later + 1) * 1000);
    await assert.rejects(read(), { code: "managed_canonical_unavailable" });
    chain.releaseSafe();
    await chain.rpc("anvil_mine", ["0x40", "0x0"]);
    assert.equal((await read()).configurationRevision, 1);
  } finally {
    t.mock.restoreAll();
    await f.close();
  }
});

test("pinned private-practice rev-2 successor passes real health, publishing, recognition and keeps rev-1 replay", async () => {
  const f = await managedServicesFixture({
    typedOwnerAuthorization: true,
    confirmPins: true,
  });
  try {
    const lr = await f.chain.deployLearningResultsV5();
    const rev2 = await f.chain.publishPrivatePracticeRevision(lr);
    assert.equal(rev2.configurationRevision, 2);
    assert.equal(rev2.learningRecords, lr);

    // Without privatePracticeTargets pinned in the sealed managed config,
    // rev 2 is refused with 409 managed_canonical_scope_changed.
    const unpinnedPrepare = await f.prepare();
    assert.equal(unpinnedPrepare.status, 409);
    assert.deepEqual(await unpinnedPrepare.json(), {
      error: "managed_canonical_scope_changed",
    });

    // Pin the exact LearningResultsV5 address in ManagedPublishingConfiguration.
    await f.setPrivatePracticeTargets({ [f.registration.scope.communityId]: lr });

    // Fresh prepare and attach succeed directly on a community already at rev 2.
    const prep = await f.prepare();
    assert.equal(prep.status, 200, await prep.clone().text());
    const selection = await prep.json();
    const att = await f.attach();
    assert.equal(att.status, 200, await att.clone().text());
    assert.equal((await att.json()).state, "attached");

    // Real scoped /health returns 200 with ownerRelease.configured = true.
    const health = await f.ownerRequest();
    assert.equal(health.status, 200, await health.clone().text());
    const healthBody = (await health.json()) as {
      ownerRelease: { configured: boolean; grantSha256: string };
    };
    assert.equal(healthBody.ownerRelease.configured, true);
    assert.equal(
      healthBody.ownerRelease.grantSha256,
      f.registration.grant.sha256,
    );

    // Real recognition and real publishing both bind canonical requests to the
    // verified rev-2 configuration digest matching the live host receiver.
    const intent = await f.acceptCanonicalIntent();
    await assert.rejects(f.recognitionClient().reserve(intent));
    const ready = await f.waitRecognitionReady(intent);
    assert.equal(ready.state, "ready");
    assert.equal(ready.recordingState, "ready");
    assert.equal(f.providerEffects().uploads, 1);

    const pinRes = await f.pinAudioOriginal(intent);
    assert.equal(pinRes.status, 200, await pinRes.clone().text());
    const pinBody = (await pinRes.json()) as {
      result: { state: string };
    };
    assert.equal(pinBody.result.state, "confirmed");
    assert.equal(f.pinAdds(), 1);

    const statusRes = await f.pinAudioStatus(intent);
    assert.equal(statusRes.status, 200, await statusRes.clone().text());
    assert.equal(
      ((await statusRes.json()) as { result: { state: string } }).result.state,
      "confirmed",
    );

    // Removing the pinned target after attachment causes /health and publishing
    // to refuse with 409 managed_canonical_scope_changed, while historical
    // prepare/reconcile/attach replay keeps identity(r) even during RPC outage.
    await f.setPrivatePracticeTargets(undefined);
    const unpinnedHealth = await f.ownerRequest();
    assert.equal(unpinnedHealth.status, 409);
    assert.deepEqual(await unpinnedHealth.json(), {
      error: "managed_canonical_scope_changed",
    });
    const unpinnedPin = await f.pinAudioStatus(intent);
    assert.equal(unpinnedPin.status, 409);
    assert.deepEqual(await unpinnedPin.json(), {
      error: "managed_canonical_scope_changed",
    });

    f.chain.unavailable(true);
    assert.deepEqual(await (await f.prepare()).json(), selection);
    assert.equal((await (await f.reconcile()).json()).state, "attached");
    assert.equal((await (await f.attach()).json()).state, "attached");
    f.chain.unavailable(false);
  } finally {
    await f.close();
  }
});

test("modified rev-2 successor, mismatched target, non-LearningResultsV5 contract, wrong communityId and rev 3 are refused", async () => {
  // Case A: modified non-learningRecords field alongside pinned target.
  {
    const f = await managedServicesFixture({ typedOwnerAuthorization: true });
    try {
      await f.prepare();
      await f.attach();
      const lr = await f.chain.deployLearningResultsV5();
      await f.setPrivatePracticeTargets({ [f.registration.scope.communityId]: lr });
      await f.chain.publishRevision((c) => ({
        ...c,
        configurationRevision: 2,
        learningRecords: lr,
        app: { ...c.app, label: "Tampered successor label" },
      }));
      const intent = await f.acceptCanonicalIntent();
      const health = await f.ownerRequest();
      assert.equal(health.status, 409);
      assert.deepEqual(await health.json(), {
        error: "managed_canonical_scope_changed",
      });
      const pin = await f.pinAudioOriginal(intent);
      assert.equal(pin.status, 409);
      assert.deepEqual(await pin.json(), {
        error: "managed_canonical_scope_changed",
      });
      await assert.rejects(f.recognitionClient().reserve(intent));
      assert.deepEqual(f.providerEffects(), {
        uploads: 0,
        identifies: 0,
        deletes: 0,
      });
      assert.equal(f.pinAdds(), 0);
    } finally {
      await f.close();
    }
  }

  // Case B & C & D: mismatched pinned target, non-LearningResultsV5 bytecode,
  // wrong-community LearningResultsV5, and revision 3.
  {
    const f = await managedServicesFixture({ typedOwnerAuthorization: true });
    try {
      await f.prepare();
      await f.attach();
      const lrValid = await f.chain.deployLearningResultsV5();
      const lrOtherValid = await f.chain.deployLearningResultsV5();
      const lrWrongCommunity = await f.chain.deployLearningResultsV5(
        hashText("foreign-community-id"),
      );

      // Publish rev 2 pointing to a non-LearningResultsV5 contract (posts.address)
      // and pin that exact address: bytecode template verification must reject it.
      const nonLearningContract = f.chain.deployment.posts.address;
      await f.setPrivatePracticeTargets({
        [f.registration.scope.communityId]: nonLearningContract,
      });
      await f.chain.publishPrivatePracticeRevision(nonLearningContract);
      const nonLrHealth = await f.ownerRequest();
      assert.equal(nonLrHealth.status, 409);
      assert.deepEqual(await nonLrHealth.json(), {
        error: "managed_canonical_scope_changed",
      });

      // Revision 3 (even with genuine LearningResultsV5 pinned) must reject 409.
      await f.setPrivatePracticeTargets({
        [f.registration.scope.communityId]: lrValid,
      });
      await f.chain.publishPrivatePracticeRevision(lrValid);
      assert.equal(f.chain.current().configurationRevision, 3);
      const rev3Health = await f.ownerRequest();
      assert.equal(rev3Health.status, 409);
      assert.deepEqual(await rev3Health.json(), {
        error: "managed_canonical_scope_changed",
      });

      // Validate strict privatePracticeTargets schema parsing rejects non-canonical/zero values.
      const pkg = f.packageInputs();
      const badZero: ManagedPublishingConfiguration = {
        ...pkg.publishing,
        privatePracticeTargets: {
          [f.registration.scope.communityId]:
            "0x0000000000000000000000000000000000000000",
        },
      };
      assert.throws(() => managedPublishingConfiguration(badZero, pkg.trust));
      // Keep unused variables checked below in separate clean chains.
      assert.notEqual(lrOtherValid, lrValid);
      assert.notEqual(lrWrongCommunity, lrValid);
    } finally {
      await f.close();
    }
  }

  // Case B2: genuine LearningResultsV5 on chain differs from pinned target.
  {
    const f = await managedServicesFixture({ typedOwnerAuthorization: true });
    try {
      await f.prepare();
      await f.attach();
      const lrPinned = await f.chain.deployLearningResultsV5();
      const lrOnChain = await f.chain.deployLearningResultsV5();
      await f.setPrivatePracticeTargets({
        [f.registration.scope.communityId]: lrPinned,
      });
      await f.chain.publishPrivatePracticeRevision(lrOnChain);
      const health = await f.ownerRequest();
      assert.equal(health.status, 409);
      assert.deepEqual(await health.json(), {
        error: "managed_canonical_scope_changed",
      });
    } finally {
      await f.close();
    }
  }

  // Case C2: genuine LearningResultsV5 deployed for a DIFFERENT communityId
  // (exact bytecode template, wrong communityId() / isAdmitted() === false).
  {
    const f = await managedServicesFixture({ typedOwnerAuthorization: true });
    try {
      await f.prepare();
      await f.attach();
      const lrForeign = await f.chain.deployLearningResultsV5(
        hashText("different-community-instance"),
      );
      await f.setPrivatePracticeTargets({
        [f.registration.scope.communityId]: lrForeign,
      });
      await f.chain.publishPrivatePracticeRevision(lrForeign);
      const health = await f.ownerRequest();
      assert.equal(health.status, 409);
      assert.deepEqual(await health.json(), {
        error: "managed_canonical_scope_changed",
      });
      const intent = await f.acceptCanonicalIntent();
      const pin = await f.pinAudioOriginal(intent);
      assert.equal(pin.status, 409);
      assert.deepEqual(await pin.json(), {
        error: "managed_canonical_scope_changed",
      });
      await assert.rejects(f.recognitionClient().reserve(intent));
      assert.deepEqual(f.providerEffects(), {
        uploads: 0,
        identifies: 0,
        deletes: 0,
      });
    } finally {
      await f.close();
    }
  }
});

test("expired grant on a pinned rev-2 community refuses health, publishing and recognition while retaining replay", async () => {
  const f = await managedServicesFixture({
    typedOwnerAuthorization: true,
    grantSeconds: 20,
    confirmPins: true,
  });
  try {
    const lr = await f.chain.deployLearningResultsV5();
    await f.chain.publishPrivatePracticeRevision(lr);
    await f.setPrivatePracticeTargets({ [f.registration.scope.communityId]: lr });
    await f.prepare();
    await f.attach();
    assert.equal((await f.ownerRequest()).status, 200);
    const intent = await f.acceptCanonicalIntent();

    await f.waitForDatabaseExpiry();

    // Scoped /health refuses expired grant (403 owner_grant_outside_window).
    const health = await f.ownerRequest();
    assert.equal(health.status, 403);
    assert.deepEqual(await health.json(), {
      error: "owner_grant_outside_window",
    });

    // Recognition reserve refuses expired grant without provider effects.
    await assert.rejects(f.recognitionClient().reserve(intent));
    assert.deepEqual(f.providerEffects(), {
      uploads: 0,
      identifies: 0,
      deletes: 0,
    });

    // Publishing pin refuses expired grant without provider pin adds.
    const pin = await f.pinAudioOriginal(intent);
    assert.equal(pin.ok, false);
    assert.equal(f.pinAdds(), 0);

    // Historical reconcile and prepare replay still succeed.
    assert.equal((await (await f.reconcile()).json()).state, "attached");
    assert.equal(
      (await (await f.prepare()).json()).selectionDigest,
      f.selection.selectionDigest,
    );
  } finally {
    await f.close();
  }
});
