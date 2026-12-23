import test from "node:test";
import assert from "node:assert/strict";
import { hashJson, hashText, publicId } from "../packages/community/common.ts";
import { directoryV3Abi } from "../packages/community/web2-directory.ts";
import { enrollmentTypedData } from "../packages/community/hosted-enrollment.ts";
import { verifyEnrollmentProof } from "../packages/community/hosted-enrollment.ts";
import { encodeFunctionData, serializeErc8010Signature, type PublicClient } from "viem";
import { mkdir, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import {
  allOperations,
  revokeHostedInvite,
} from "../packages/community/hosted-enrollment-store.ts";
import {
  hostedFixture,
  lower,
} from "./fixtures/hosted-community-enrollment.ts";
import { createHostedEnrollmentService } from "../services/hosted-community-enrollment.ts";

// Failure plan is in the admitted doc. These invoke real HTTP handlers, D1,
// local chain, signatures and compiled contracts; no successful RPC is mocked.
test("permissionless enrollment registers once without an invite and admits no top-up", async () => {
  const f = await hostedFixture();
  try {
    const input = await f.permissionless(),
      prepared = await f.prepare(input);
    assert.equal(prepared.e.inviteId, null);
    assert.equal(prepared.e.allowanceId, null);
    const repeat = await f.post("/prepare", input.body);
    assert.equal(repeat.status, 200, JSON.stringify(repeat));
    assert.equal(repeat.body.enrollmentId, prepared.e.id);
    assert.equal((await f.post("/redeem", prepared.registrationAuth)).status, 200);
    await f.mine();
    const status = await f.post("/status", prepared.auth);
    assert.equal(status.status, 200, JSON.stringify(status));
    assert.deepEqual(
      (status.body.operations as { kind: string; state: string }[]).map((op) => op.kind),
      ["registration"],
    );
    assert.equal(
      (status.body.operations as { state: string }[])[0]!.state,
      "consumed",
    );
    const sent = f.state.sendCount;
    assert.equal((await f.post("/redeem", prepared.registrationAuth)).status, 200);
    assert.equal(f.state.sendCount, sent);
    const topup = await f.post("/initial-topup", {
      enrollmentId: prepared.auth.enrollmentId,
      controllerSignature: prepared.auth.controllerSignature,
      recipientProofs: [],
    });
    assert.equal(topup.status, 409);
    assert.equal(topup.body.error, "hosted_topup_allowance_required");
    assert.equal((await allOperations(f.db, prepared.e.id)).length, 1);
    const budgets = await f.db
      .prepare("SELECT scope FROM spending_budgets ORDER BY scope")
      .all<{ scope: string }>();
    assert.deepEqual(
      budgets.results.map((row) => row.scope),
      [`hosted:${f.policy.pilotId}:global`],
    );
  } finally {
    await f.close();
  }
});
test("a zero-tip registration rejects a nonzero priority fee and resumes the same planned nonce", async () => {
  const f = await hostedFixture({ maxPriorityFeePerGas: "0" }, { lowFeeQuote: true });
  try {
    const p = await f.prepare(await f.permissionless());
    const { createHostedEnrollmentService } = await import(
      "../services/hosted-community-enrollment.ts"
    );
    const changedFee = createHostedEnrollmentService({
      ...f.runtime,
      registrar: {
        ...f.runtime.registrar,
        signTransaction: (tx) =>
          f.runtime.registrar.signTransaction({ ...tx, maxPriorityFeePerGas: 1n }),
      },
    });
    const refused = await f.post("/redeem", p.registrationAuth, changedFee);
    assert.equal(refused.status, 503);
    assert.equal(refused.body.error, "hosted_original_payload_mismatch");
    const planned = await allOperations(f.db, p.e.id);
    assert.equal(planned.length, 1);
    const original = planned[0]!;
    assert.equal(original.state, "planned");
    assert.equal(original.raw, null);
    assert.equal(original.tx_hash, null);
    assert.equal(original.attempts, 0);
    assert.equal(f.state.sendCount, 0);

    const resumed = await f.post("/redeem", p.registrationAuth);
    assert.equal(resumed.status, 200, JSON.stringify(resumed));
    await f.mine();
    assert.equal((await f.post("/status", p.auth)).status, 200);
    const settled = await allOperations(f.db, p.e.id);
    assert.equal(settled.length, 1);
    const saved = settled[0]!;
    assert.equal(saved.id, original.id);
    assert.equal(saved.request_hash, original.request_hash);
    assert.equal(saved.nonce, original.nonce);
    assert.equal(saved.state, "consumed");
    assert.equal(saved.attempts, 1);
    assert.equal(f.state.sendCount, 1);
  } finally {
    await f.close();
  }
});
test("hosted controller enrollment registers once, stays unlisted and exposes no private original", async () => {
  const f = await hostedFixture();
  try {
    const i = await f.invite(),
      p = await f.prepare(i);
    assert.equal((await f.post("/redeem", p.registrationAuth)).status, 200);
    await f.mine();
    const status = await f.post("/status", p.auth);
    assert.equal(status.status, 200, JSON.stringify(status));
    assert.equal(
      (status.body.operations as { state: string }[])[0]!.state,
      "consumed",
    );
    assert.equal(
      await f.local.readContract({
        address: f.directory,
        abi: directoryV3Abi,
        functionName: "isDiscoverable",
        args: [i.profile.communityId],
      }),
      false,
    );
    const ops = await allOperations(f.db, p.e.id);
    assert.equal(ops.length, 1);
    assert(ops[0]!.raw);
    const publicText = JSON.stringify(status.body);
    for (const privateText of [
      i.secret,
      p.auth.controllerSignature,
      ops[0]!.raw!,
    ])
      assert(!publicText.includes(privateText));
    const sent = f.state.sendCount;
    assert.equal((await f.post("/redeem", p.registrationAuth)).status, 200);
    assert.equal(f.state.sendCount, sent);
    console.log(
      JSON.stringify({
        proof: "hosted-registration",
        community: i.profile.communityId,
        transaction: ops[0]!.tx_hash,
        receipt: JSON.parse(ops[0]!.receipt!),
      }),
    );
  } finally {
    await f.close();
  }
});
test("failed installation readback produces zero registrar signatures and broadcasts before one successful registration", async () => {
  const f = await hostedFixture();
  try {
    const i = await f.invite(),
      p = await f.prepare(i);
    f.state.installationStatus = 503;
    assert.deepEqual(await f.post("/redeem", p.registrationAuth), {
      status: 503,
      body: { error: "installation_https_unavailable" },
    });
    assert.equal(f.state.registrarSignatures, 0, "unavailable installation produced no registrar signature");
    assert.equal(f.state.sendCount, 0, "unavailable installation produced no broadcast");
    assert.equal((await allOperations(f.db, p.e.id)).length, 0, "unavailable installation reserved no operation");

    f.state.installationStatus = 200;
    f.state.installationMismatch = true;
    assert.deepEqual(await f.post("/redeem", p.registrationAuth), {
      status: 409,
      body: { error: "installation_configuration_mismatch" },
    });
    assert.equal(f.state.registrarSignatures, 0, "mismatched installation produced no registrar signature");
    assert.equal(f.state.sendCount, 0, "mismatched installation produced no broadcast");
    assert.equal((await allOperations(f.db, p.e.id)).length, 0, "mismatched installation reserved no operation");

    f.state.installationMismatch = false;
    f.state.installationProofInvalid = true;
    assert.deepEqual(await f.post("/redeem", p.registrationAuth), {
      status: 409,
      body: { error: "installation_proof_invalid" },
    });
    assert.equal(f.state.registrarSignatures, 0, "a substituted installation key produced no registrar signature");
    assert.equal(f.state.sendCount, 0, "a substituted installation key produced no broadcast");
    assert.equal((await allOperations(f.db, p.e.id)).length, 0, "a substituted installation key reserved no operation");

    f.state.installationProofInvalid = false;
    assert.equal((await f.post("/redeem", p.registrationAuth)).status, 200);
    assert.equal(f.state.registrarSignatures, 1, "successful readback produced exactly one registrar signature");
    assert.equal(f.state.sendCount, 1, "successful readback produced exactly one broadcast");
    await f.mine();
    f.state.installationStatus = 503;
    assert.equal((await f.post("/redeem", p.registrationAuth)).status, 200, "receipt recovery does not depend on the installation staying up");
    assert.equal(f.state.registrarSignatures, 1);
    assert.equal(f.state.sendCount, 1);
    const operations = await allOperations(f.db, p.e.id);
    assert.equal(operations.length, 1);
    assert.equal(operations[0]!.state, "consumed");
  } finally {
    await f.close();
  }
});

test("concurrent exact redeem shares original nonce and one send; conflicting prepare cannot steal binding", async () => {
  const f = await hostedFixture();
  try {
    const i = await f.invite(),
      p = await f.prepare(i);
    const altered = structuredClone(i.body);
    altered.profile.installationId = publicId();
    assert.notEqual((await f.post("/prepare", altered)).status, 200);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => f.post("/redeem", p.registrationAuth)),
    );
    for (const r of results) assert.equal(r.status, 200, JSON.stringify(r));
    assert.equal(f.state.sendCount, 1);
    assert.equal((await allOperations(f.db, p.e.id)).length, 1);
    await f.mine();
    assert.equal((await f.post("/status", p.auth)).status, 200);
  } finally {
    await f.close();
  }
});
// The slower of two requests is held at a fixed point until the faster one has
// registered the community, so the order does not depend on the machine.
for (const point of ["before its first check", "before its own dispatch"] as const)
  test(`a redeem overtaken ${point} reports the registration instead of failing`, async () => {
    const f = await hostedFixture();
    try {
      const p = await f.prepare(await f.invite());
      let overtaken = 0;
      const overtake = async () => {
        overtaken++;
        const faster = await f.post("/redeem", p.registrationAuth);
        assert.equal(faster.status, 200, JSON.stringify(faster));
        assert.equal(f.state.sendCount, 1);
      };
      const slower = createHostedEnrollmentService({
        ...f.runtime,
        ...(point === "before its first check"
          ? { readInstallation: async (...request: Parameters<typeof fetch>) => {
              await overtake();
              return f.runtime.readInstallation!(...request);
            } }
          : { registrar: {
              ...f.runtime.registrar,
              signTransaction: async (...unsigned: Parameters<typeof f.runtime.registrar.signTransaction>) => {
                await overtake();
                return f.runtime.registrar.signTransaction(...unsigned);
              },
            } }),
      });
      const result = await f.post("/redeem", p.registrationAuth, slower);
      assert.equal(overtaken, 1);
      assert.equal(result.status, 200, JSON.stringify(result));
      assert.equal(f.state.sendCount, 1, "the overtaken request sends nothing");
      await f.mine();
      assert.equal((await f.post("/status", p.auth)).status, 200);
      const operations = await allOperations(f.db, p.e.id);
      assert.equal(operations.length, 1);
      assert.equal(operations[0]!.state, "consumed");
    } finally {
      await f.close();
    }
  });
test("a registration the Directory refuses still fails without a signature when nobody registered it", async () => {
  const f = await hostedFixture();
  try {
    const p = await f.prepare(await f.invite());
    const hash = await f.wallet.writeContract({
      address: f.directory,
      abi: directoryV3Abi,
      functionName: "configureRegistrar",
      args: ["0x0000000000000000000000000000000000000000", 0n, 100n, 1n],
    });
    await f.local.waitForTransactionReceipt({ hash });
    assert.deepEqual(await f.post("/redeem", p.registrationAuth), {
      status: 503,
      body: { error: "hosted_unavailable" },
    });
    assert.equal(f.state.registrarSignatures, 0);
    assert.equal(f.state.sendCount, 0);
    assert.equal((await allOperations(f.db, p.e.id)).length, 0);
  } finally {
    await f.close();
  }
});
test("expiry and revocation stop new registration without losing prepared identity", async () => {
  const f = await hostedFixture();
  try {
    const i = await f.invite({ ttl: 20 }),
      p = await f.prepare(i);
    f.state.clock += 20;
    assert.notEqual((await f.post("/redeem", p.registrationAuth)).status, 200);
    assert.equal(f.state.sendCount, 0);
    f.state.clock -= 20;
    const j = await f.invite(),
      q = await f.prepare(j);
    await revokeHostedInvite(f.db, j.id);
    assert.notEqual((await f.post("/redeem", q.registrationAuth)).status, 200);
    assert.equal(f.state.sendCount, 0);
  } finally {
    await f.close();
  }
});
test("wrong source, CID bytes, policy acknowledgement and typed domain are refused", async () => {
  const f = await hostedFixture();
  try {
    const i = await f.invite();
    const bad = structuredClone(i.body);
    bad.profile.sourceCommit = "f".repeat(40);
    assert.equal(
      (await f.post("/prepare", bad)).body.error,
      "unaccepted_hosted_deployment",
    );
    assert.equal(
      (await f.post("/prepare", { ...i.body, noticeSha256: hashText("other") }))
        .body.error,
      "pilot_notice_required",
    );
    f.state.invalidPin = true;
    assert.equal(
      (await f.post("/prepare", i.body)).body.error,
      "configuration_pin_unavailable",
    );
    f.state.invalidPin = false;
    const p = await f.prepare(i),
      typed = enrollmentTypedData(p.e);
    const wrong = await f.accounts.controller.signTypedData({
      ...typed,
      domain: { ...typed.domain, chainId: 6343 },
    });
    assert.equal(
      (await f.post("/redeem", { ...p.registrationAuth, controllerSignature: wrong })).body
        .error,
      "enrollment_authentication_failed",
    );
    const wrongContract = await f.accounts.controller.signTypedData({
      ...typed,
      domain: {
        ...typed.domain,
        verifyingContract: f.accounts.stranger.address,
      },
    });
    assert.equal(
      (
        await f.post("/redeem", {
          ...p.registrationAuth,
          controllerSignature: wrongContract,
        })
      ).body.error,
      "enrollment_authentication_failed",
    );
    assert.equal(f.state.sendCount, 0);
  } finally {
    await f.close();
  }
});
test("real deployed ERC1271 controller proof succeeds and wrong signer fails without account activation shortcuts", async () => {
  const f = await hostedFixture();
  try {
    const a = f.compiled.MockAccount!;
    const hash = await f.wallet.deployContract({
      abi: a.abi,
      bytecode: a.bytecode,
    });
    const receipt = await f.local.waitForTransactionReceipt({ hash });
    assert(receipt.contractAddress);
    const account = lower(receipt.contractAddress),
      i = await f.invite({ controller: account }),
      p = await f.prepare(i);
    assert.notEqual((await f.post("/redeem", p.registrationAuth)).status, 200);
    const init = await f.wallet.writeContract({
      address: account,
      abi: a.abi,
      functionName: "initialize",
      args: [f.accounts.controller.address],
    });
    await f.local.waitForTransactionReceipt({ hash: init });
    await f.mine();
    const wrong = await f.accounts.stranger.signTypedData(
      enrollmentTypedData(p.e),
    );
    assert.equal(
      (await f.post("/redeem", { ...p.registrationAuth, controllerSignature: wrong })).body
        .error,
      "enrollment_authentication_failed",
    );
    assert.equal((await f.post("/redeem", p.registrationAuth)).status, 200);
    await f.mine();
    assert.equal((await f.post("/status", p.auth)).status, 200);
  } finally {
    await f.close();
  }
});

test("code-free ERC8010 enrollment verification executes locally without a public write and fences delayed safe views", async () => {
  const f = await hostedFixture();
  try {
    const account = f.compiled.MockAccount!, initializer = f.compiled.MockInitializer!;
    const deployed = await f.local.waitForTransactionReceipt({ hash: await f.wallet.deployContract({ abi: account.abi, bytecode: account.bytecode }) });
    const initialized = await f.local.waitForTransactionReceipt({ hash: await f.wallet.deployContract({ abi: initializer.abi, bytecode: initializer.bytecode }) });
    assert(deployed.contractAddress && initialized.contractAddress);
    await f.mine();
    const controller = f.accounts.stranger;
    const p = await f.prepare(await f.invite({ controller: lower(controller.address) }));
    const wrapped = serializeErc8010Signature({
      authorization: await controller.signAuthorization({ contractAddress: deployed.contractAddress, chainId: 0, nonce: await f.local.getTransactionCount({ address: controller.address }) }),
      address: initialized.contractAddress,
      data: encodeFunctionData({ abi: initializer.abi, functionName: "activate", args: [controller.address, f.accounts.controller.address] }),
      signature: await f.accounts.controller.signTypedData(enrollmentTypedData(p.e)),
    });
    const before = await f.local.getTransactionCount({ address: controller.address });
    await verifyEnrollmentProof(f.runtime.client, f.policy, p.e, lower(controller.address), wrapped, f.runtime.now);
    assert.equal(await f.local.getCode({ address: controller.address }), undefined);
    assert.equal(await f.local.getTransactionCount({ address: controller.address }), before);
    assert.equal(f.state.sendCount, 0);
    await assert.rejects(verifyEnrollmentProof(f.runtime.client, f.policy, p.e, lower(controller.address), `0x${wrapped.slice(4)}`, f.runtime.now));
    const wrong = serializeErc8010Signature({
      authorization: await controller.signAuthorization({ contractAddress: deployed.contractAddress, chainId: 0, nonce: before }),
      address: initialized.contractAddress,
      data: encodeFunctionData({abi:initializer.abi,functionName:"activate",args:[controller.address,f.accounts.controller.address]}),
      signature:await f.accounts.publisher.signTypedData(enrollmentTypedData(p.e)),
    });
    await assert.rejects(verifyEnrollmentProof(f.runtime.client,f.policy,p.e,lower(controller.address),wrong,f.runtime.now));
    const delayed = (after: () => void) => new Proxy(f.runtime.client, {
      get(target, property) {
        if (property !== "verifyTypedData") return Reflect.get(target, property);
        return async (request: Parameters<PublicClient["verifyTypedData"]>[0]) => { const result = await target.verifyTypedData(request); after(); return result; };
      },
    });
    const clock = f.state.clock;
    await assert.rejects(verifyEnrollmentProof(delayed(() => { f.state.clock = p.e.expiresAt; }), f.policy, p.e, lower(controller.address), wrapped, f.runtime.now));
    f.state.clock = clock;
    const checkpoint = await f.rpc("evm_snapshot", []);
    await f.rpc("anvil_mine",["0x40","0x1"]);
    await f.mine();
    const reorganized = new Proxy(f.runtime.client, {
      get(target, property) {
        if(property !== "verifyTypedData") return Reflect.get(target,property);
        return async (request:Parameters<PublicClient["verifyTypedData"]>[0])=>{
          const result=await target.verifyTypedData(request);
          await f.rpc("evm_revert",[checkpoint]);
          await f.rpc("anvil_mine",["0x44","0x2"]);
          await f.mine();
          return result;
        };
      },
    });
    await assert.rejects(verifyEnrollmentProof(reorganized,f.policy,p.e,lower(controller.address),wrapped,f.runtime.now),/hosted_chain_reorganized/);
    f.state.failRpc = true;
    await assert.rejects(verifyEnrollmentProof(f.runtime.client, f.policy, p.e, lower(controller.address), wrapped, f.runtime.now));
    assert.equal(f.state.sendCount, 0);
    const evidenceDirectory = process.env.PIRATE_WALLET_AUTHORITY_EVIDENCE_DIRECTORY ?? ".local/web2-owner-signing-implementation/enrollment";
    await mkdir(evidenceDirectory,{recursive:true});
    await writeFile(`${evidenceDirectory}/account-proof.json`,JSON.stringify({
      checkedRevision:execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim(),
      scope:"Disposable Anvil, actual account/initializer and public-client read execution; no MOSS or public-provider acceptance",
      enrollmentId:p.e.id,configurationDigest:hashJson(p.e.plan.config),proofDigest:hashText(wrapped),
      deploymentTransactions:[deployed.transactionHash,initialized.transactionHash],verificationPublicWrites:f.state.sendCount,
      accountNonceBefore:before,accountNonceAfter:await f.local.getTransactionCount({address:controller.address}),
    },null,2));
  } finally { f.state.failRpc = false; await f.close(); }
});
test("replacement invite and installation cannot reset a redeemed lifetime allowance", async () => {
  const f = await hostedFixture();
  try {
    const i = await f.invite(),
      p = await f.prepare(i);
    assert.equal((await f.post("/redeem", p.registrationAuth)).status, 200);
    await f.mine();
    const j = await f.invite({ allowanceId: i.allowanceId }),
      q = await f.prepare(j);
    assert.notEqual((await f.post("/redeem", q.registrationAuth)).status, 200);
    assert.equal(f.state.sendCount, 1);
    assert.equal((await allOperations(f.db, q.e.id)).length, 0);
  } finally {
    await f.close();
  }
});
test("unknown service schema refuses before any signing or registration", async () => {
  const f = await hostedFixture();
  try {
    const i = await f.invite();
    await f.db.prepare("CREATE TABLE xcf_untracked(value TEXT)").run();
    assert.equal(
      (await f.post("/prepare", i.body)).body.error,
      "hosted_schema_mismatch",
    );
    assert.equal(f.state.sendCount, 0);
  } finally {
    await f.close();
  }
});
test("competing valid preparations bind one original and unauthenticated status is opaque", async () => {
  const f = await hostedFixture();
  try {
    const i = await f.invite(),
      j = await f.invite();
    const results = await Promise.all([
      f.post("/prepare", i.body),
      f.post("/prepare", { ...j.body, inviteToken: i.secret }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    const known = results.find((r) => r.status === 200)!.body.enrollmentId;
    const sig = `0x${"01".repeat(65)}`;
    assert.deepEqual(
      await f.post("/status", {
        enrollmentId: known,
        controllerSignature: sig,
      }),
      await f.post("/status", {
        enrollmentId: publicId(),
        controllerSignature: sig,
      }),
    );
  } finally {
    await f.close();
  }
});
test("a slow real signer cannot dispatch against an expired safe-view age", async () => {
  const f = await hostedFixture();
  try {
    const i = await f.invite(),
      p = await f.prepare(i);
    const { createHostedEnrollmentService } = await import(
      "../services/hosted-community-enrollment.ts"
    );
    const slow = createHostedEnrollmentService({
      ...f.runtime,
      registrar: {
        ...f.runtime.registrar,
        signTransaction: async (tx) => {
          const raw = await f.runtime.registrar.signTransaction(tx);
          f.state.clock += 301;
          return raw;
        },
      },
    });
    assert.equal(
      (await f.post("/redeem", p.registrationAuth, slow)).body.error,
      "hosted_safe_view_unavailable",
    );
    assert.equal(f.state.sendCount, 0);
    const ops = await allOperations(f.db, p.e.id);
    assert.equal(ops[0]!.state, "signed");
    await revokeHostedInvite(f.db, i.id);
    f.state.clock -= 301;
    const j = await f.invite(),
      q = await f.prepare(j);
    assert.equal(
      (await f.post("/redeem", q.registrationAuth)).body.error,
      "hosted_sender_unresolved_original",
    );
    assert.equal(f.state.sendCount, 0);
  } finally {
    await f.close();
  }
});
test("an inclusion-time revert charges the full bound and meters actual gas without granting community authority", async () => {
  const f = await hostedFixture();
  try {
    const i = await f.invite(),
      p = await f.prepare(i);
    f.state.beforeSend = async () => {
      const hash = await f.wallet.writeContract({
        address: f.directory,
        abi: directoryV3Abi,
        functionName: "configureRegistrar",
        args: ["0x0000000000000000000000000000000000000000", 0n, 100n, 1n],
      });
      await f.local.waitForTransactionReceipt({ hash });
    };
    assert.equal((await f.post("/redeem", p.registrationAuth)).status, 200);
    await f.mine();
    assert.equal((await f.post("/status", p.auth)).status, 200);
    const op = (await allOperations(f.db, p.e.id))[0]!;
    assert.equal(op.state, "reverted");
    const receipt = JSON.parse(op.receipt!);
    assert.equal(receipt.principal, "0");
    assert(BigInt(receipt.cost) > 0n);
    assert.equal(receipt.chargedBoundWei, op.reservation);
    const budget = await f.db
      .prepare("SELECT spent,reserved FROM spending_budgets WHERE scope=?")
      .bind(`hosted:${f.policy.pilotId}:global`)
      .first<{ spent: string; reserved: string }>();
    assert.equal(budget?.spent, op.reservation);
    assert.equal(budget?.reserved, "0");
    assert.equal(
      await f.local.readContract({
        address: f.directory,
        abi: directoryV3Abi,
        functionName: "isDiscoverable",
        args: [i.profile.communityId],
      }),
      false,
    );
  } finally {
    await f.close();
  }
});
test("real RPC transport outage is unavailable rather than invalid controller and preserves original recovery", async () => {
  const f = await hostedFixture();
  try {
    const i = await f.invite(),
      p = await f.prepare(i);
    assert.equal((await f.post("/redeem", p.registrationAuth)).status, 200);
    await f.mine();
    const before = await allOperations(f.db, p.e.id),
      sends = f.state.sendCount;
    f.state.failRpc = true;
    const status = await f.post("/status", p.auth);
    assert.equal(status.status, 503);
    assert.deepEqual(status.body, {
      error: "enrollment_authentication_unavailable",
    });
    assert.equal((await f.post("/redeem", p.registrationAuth)).status, 503);
    assert.equal(f.state.sendCount, sends);
    assert.deepEqual(await allOperations(f.db, p.e.id), before);
    f.state.failRpc = false;
    assert.equal((await f.post("/status", p.auth)).status, 200);
    const after = (await allOperations(f.db, p.e.id))[0]!;
    assert.equal(after.raw, before[0]!.raw);
    assert.equal(after.tx_hash, before[0]!.tx_hash);
    assert.equal(after.nonce, before[0]!.nonce);
    assert.equal(f.state.sendCount, sends);
  } finally {
    f.state.failRpc = false;
    await f.close();
  }
});
test("actual wrong-chain RPC and corrupt stored evidence are unavailable, not invalid wallet proofs", async () => {
  const f = await hostedFixture();
  try {
    const i = await f.invite(),
      p = await f.prepare(i);
    await f.rpc("anvil_setChainId", [6343]);
    assert.deepEqual(await f.post("/redeem", p.registrationAuth), {
      status: 503,
      body: { error: "enrollment_authentication_unavailable" },
    });
    assert.equal(f.state.sendCount, 0);
    await f.rpc("anvil_setChainId", [31337]);
    const saved = await f.db
      .prepare("SELECT body FROM hosted_preparations WHERE id=?")
      .bind(p.e.id)
      .first<{ body: string }>();
    assert(saved);
    const broken = JSON.parse(saved.body);
    broken.plan.profile.sourceCommit = "not-a-commit";
    await f.db
      .prepare("UPDATE hosted_preparations SET body=? WHERE id=?")
      .bind(JSON.stringify(broken), p.e.id)
      .run();
    assert.deepEqual(await f.post("/status", p.auth), {
      status: 503,
      body: { error: "enrollment_authentication_unavailable" },
    });
    assert.equal(f.state.sendCount, 0);
    await f.db
      .prepare("UPDATE hosted_preparations SET body=? WHERE id=?")
      .bind(saved.body, p.e.id)
      .run();
    assert.equal((await f.post("/redeem", p.registrationAuth)).status, 200);
  } finally {
    await f.close();
  }
});
