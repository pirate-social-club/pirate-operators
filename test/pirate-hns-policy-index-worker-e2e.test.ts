import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Hex } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import {
  startPirateNameClaimServer, type RunningClaimServer, type StartClaimServerOptions,
} from "../services/pirate-name-claim-server.ts";

async function eventually(description: string, check: () => Promise<boolean>) {
  const deadline = Date.now() + 8_000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, description);
    await sleep(50);
  }
}

test("the claim server maintains the operator policy index at the safe pin", { timeout: 90_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "policy-worker-"));
  const policyDbPath = join(dir, "policy.sqlite");
  const plansDbPath = join(dir, "plans.sqlite");
  const stack = await startLocalV4Stack();
  let server: RunningClaimServer | undefined;
  let gate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const scans: string[] = [];
  const errors: { event: string; tld: string }[] = [];
  const communityId: Hex = `0x${"ab".repeat(32)}`;
  const origin = "https://operator.example";
  const actor = { status: "authenticated", actorId: "operator", role: "community_admin", csrfVerified: true } as const;

  // Relay policy RPC to Anvil. Only the selected namespace's history is unavailable.
  let unavailable: Hex | undefined;
  let gatedNamespace: Hex | undefined;
  const relay = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    res.setHeader("content-type", "application/json");
    if (body.method === "eth_getLogs") {
      const namespace = body.params[0].topics?.[1];
      if (typeof namespace === "string") {
        scans.push(namespace);
        if (namespace === unavailable) {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32602, message: "history unavailable" } }));
          return;
        }
        if (namespace === gatedNamespace) await gate?.promise;
      }
    }
    const response = await fetch(stack.rpcUrl, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    res.end(await response.text());
  });
  try {
    const endpoint = new URL(stack.rpcUrl);
    await new Promise<void>(resolve => relay.listen(0, endpoint.hostname, resolve));
    const address = relay.address();
    assert.ok(address && typeof address !== "string");
    endpoint.port = String(address.port);
    const admit = (tld: string) => stack.admitTld({ tld, communityId, authTag: tld, scopeTag: tld, salesEnabled: true });
    const reef = await admit("reef");
    const fleet = await admit("fleet");
    const dock = await admit("dock");
    unavailable = reef.namespaceId;
    const ns = fleet.namespaceId;
    gatedNamespace = ns;
    const recipient = stack.accounts.memberA.address;
    await stack.writeReg(0, "setPremiumPrices", [ns, [{ label: "port", primaryPrice: 70n, annualRenewalPrice: 20n }]]);
    await stack.writeReg(0, "setReservations", [ns, ["gate"], [recipient]]);
    await stack.testClient.mine({ blocks: 135 });
    const operatorPolicy = { policyDbPath };
    const operatorWrite = { policyDbPath, plansDbPath };
    const options: StartClaimServerOptions = {
      config: {
        host: endpoint.hostname, port: 0, tld: "reef", authorization: reef.scopeAuth,
        tlds: [{ tld: "reef", authorization: reef.scopeAuth }, { tld: "fleet", authorization: fleet.scopeAuth }],
        sqlitePath: join(dir, "claims.sqlite"), rpcUrl: stack.rpcUrl, source: stack.source,
        expectedSourceSha256: stack.expectedSourceSha256, maxSourceAgeSeconds: 900,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 }, suggestMaxAttempts: 4,
        gas: { gasLimit: 500_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: communityId, budgetLimitWei: 10n ** 18n },
      },
      proofs: {
        async verifyNamespace() { throw new Error("unexpected proof"); },
        async verifyScope() { throw new Error("unexpected proof"); },
      },
      authenticate: async () => ({ subjectId: "member", recipient }),
      signGrant: async () => { throw new Error("unexpected grant"); },
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async () => { throw new Error("unexpected submission"); },
      sourceOptions: stack.sourceOptions,
      operatorAuth: {
        trustedOrigin: origin, authenticate: () => actor, recheckAuthorization: () => actor,
        sourceOptions: async () => ({ ...await stack.sourceOptions(), rpcUrl: endpoint.href }),
      },
      operatorPolicy, operatorWrite, logError: line => errors.push(JSON.parse(line)),
    };
    async function request(path: string, body?: unknown) {
      const response = await fetch(server!.url + "/api/pirate-names/" + path, body ? {
        method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body),
      } : {});
      const data = await response.text();
      assert.equal(response.status, 200, data);
      return JSON.parse(data);
    }
    const fleetPath = "operator/tlds/fleet/";
    const safe = () => stack.publicClient.getBlock({ blockTag: "safe" });
    // Observe a background commit without waking the worker through an operator request.
    async function waitForTip(namespace: Hex, hash: Hex) {
      await eventually("expected a ready policy checkpoint at the safe block", async () => {
        if (!existsSync(policyDbPath)) return false;
        const db = new DatabaseSync(policyDbPath, { readOnly: true });
        try {
          return !!db.prepare("SELECT 1 FROM policy_tip WHERE namespace_id=? AND ready=1 AND block_hash=?")
            .get(namespace, hash);
        } finally {
          db.close();
        }
      });
    }
    const preview = async () => {
      const pin = await safe();
      return request(fleetPath + "write-preview", {
        review: { operator: stack.accounts.admin.address, enrollmentEpoch: 1,
          safeBlockNumber: String(pin.number), safeBlockHash: pin.hash },
        changes: { premiums: [{ label: "cove", price: { primary: "90", renewal: "20" } }] },
      });
    };

    await t.test("rejected policy configuration leaves no claims scope or enrollment on restart", async () => {
      const sqlitePath = join(dir, "restart.sqlite");
      const rejectedCommunity: Hex = `0x${"cd".repeat(32)}`;
      const config = {
        ...options.config, sqlitePath, indexerIntervalSeconds: 0,
        authorization: { ...reef.scopeAuth, communityId: rejectedCommunity },
        tlds: options.config.tlds!.map(entry => ({
          ...entry, authorization: { ...entry.authorization, communityId: rejectedCommunity },
        })),
      };
      const start = async (changes: Partial<StartClaimServerOptions>) => {
        const unexpected = await startPirateNameClaimServer({ ...options, config, ...changes });
        await unexpected.close();
      };
      await assert.rejects(start({
        operatorWrite: { ...operatorWrite, policyDbPath: join(dir, "other.sqlite") },
      }), /invalid_config/);
      const wrongSource = async () => ({
        ...await stack.sourceOptions(), source: { ...stack.source, registry: recipient },
      });
      const wrongWrite = { ...operatorWrite, sourceOptions: wrongSource };
      await assert.rejects(start({ operatorWrite: wrongWrite }), /invalid_config/);
      // Rebinding to another community would fail if a rejected start had persisted its scope.
      const corrected = await startPirateNameClaimServer({
        ...options,
        config: {
          ...options.config, sqlitePath, indexerIntervalSeconds: 0, tld: "fleet", authorization: fleet.scopeAuth,
          tlds: [{ tld: "fleet", authorization: fleet.scopeAuth, claimsEnabled: false }],
        },
      });
      try {
        assert.deepEqual(corrected.listTlds().map(({ tld, claimsEnabled }) => [tld, claimsEnabled]), [["fleet", false]]);
      } finally {
        await corrected.close();
      }

      // Each single mount must also reject its source before consulting the now-bound claims DB.
      await assert.rejects(start({ operatorPolicy: undefined, operatorWrite: wrongWrite }), /invalid_config/);
      await assert.rejects(start({
        operatorPolicy: { ...operatorPolicy, sourceOptions: wrongSource }, operatorWrite: undefined,
      }), /invalid_config/);
    });

    const stop = async () => {
      gate?.resolve();
      await server?.close();
    };
    await t.test("startup, a failing peer, addTld and a moving safe head share one fair writer", async sub => {
      sub.after(stop);
      gate = Promise.withResolvers<void>();
      server = await startPirateNameClaimServer(options);
      const pin = await safe();
      await eventually("startup did not start the fleet scan", async () => scans.includes(ns));
      assert.ok(errors.some(e => e.event === "claim_server_policy_sync_error" && e.tld === "reef"));
      await eventually("holdings blocked on the policy worker", async () => {
        const view = await request("holdings");
        return view.indexUpToDate && view.indexedBlockNumber === String(pin.number);
      });
      await server.addTld({ tld: "dock", authorization: dock.scopeAuth, claimsEnabled: false });
      assert.ok(!scans.includes(dock.namespaceId));
      gate.resolve();
      await waitForTip(ns, pin.hash);
      await waitForTip(dock.namespaceId, pin.hash);
      assert.deepEqual(scans.filter(id => id !== unavailable).slice(0, 3), [ns, dock.namespaceId, ns]);
      const view = await request(fleetPath + "overrides");
      assert.equal(view.snapshotReady, true);
      assert.equal(view.safeBlockHash, pin.hash);
      assert.deepEqual(view.overrides.map((item: Record<string, unknown>) =>
        [item.label, item.primaryPrice, item.reservedFor]), [["gate", null, recipient], ["port", "70", null]]);
      const plan = await preview();
      assert.equal(plan.status, "ready", JSON.stringify(plan));
      assert.equal(plan.checkedBlock.hash, pin.hash);

      // A single miss wakes the writer before the next periodic tick.
      await stack.settle();
      const moved = await safe();
      await request(fleetPath + "overrides");
      await waitForTip(ns, moved.hash);
      const updated = await request(fleetPath + "overrides");
      assert.equal(updated.snapshotReady, true);
      assert.equal(updated.safeBlockHash, moved.hash);
    });

    await t.test("write-only startup, preview and unfinished resume track moving safe hashes", async sub => {
      sub.after(stop);
      await stack.settle();
      server = await startPirateNameClaimServer({ ...options, operatorPolicy: undefined });
      await waitForTip(ns, (await safe()).hash);
      await stack.settle();
      await preview();
      await waitForTip(ns, (await safe()).hash);
      const plan = await preview();
      assert.equal(plan.status, "ready", JSON.stringify(plan));
      await stack.settle();
      const resume = () => request(fleetPath + "write-resume", { planId: plan.planId });
      await resume();
      const pin = await safe();
      await waitForTip(ns, pin.hash);
      const resumed = await resume();
      assert.equal(resumed.status, "ready", JSON.stringify(resumed));
      assert.equal(resumed.checkedBlock.hash, pin.hash);
    });

    await t.test("policy-only restart, periodic catch-up and draining an in-flight scan", async sub => {
      sub.after(stop);
      server = await startPirateNameClaimServer({ ...options, operatorWrite: undefined, indexerIntervalSeconds: 1 });
      await stack.writeReg(0, "setReservations", [ns, ["anchor"], [recipient]]);
      await stack.settle();
      await waitForTip(ns, (await safe()).hash);
      const view = await request(fleetPath + "overrides");
      assert.equal(view.snapshotReady, true);
      assert.equal(view.overrides.find((item: { label: string }) => item.label === "anchor").reservedFor, recipient);
      gate = Promise.withResolvers<void>();
      scans.length = 0;
      await stack.settle();
      await eventually("timer did not start a scan", async () => scans.includes(ns));
      let closed = false;
      const closing = server.close().then(() => { closed = true; });
      await sleep(100);
      assert.equal(closed, false);
      gate.resolve();
      await closing;
      await waitForTip(ns, (await safe()).hash);
    });
  } finally {
    relay.close();
    await stack.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
