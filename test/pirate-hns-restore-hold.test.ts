import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { keccak256, stringToHex } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import {
  startPirateNameClaimServer, type PirateClaimServerTldConfig, type RunningClaimServer,
} from "../services/pirate-name-claim-server.ts";

const gas = (id: string) => ({
  gasLimit: 800_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n,
  budgetBucket: keccak256(stringToHex(id)), budgetLimitWei: 16_000_000_000_000_000n,
});

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "names-hold-"));
  const sqlitePath = join(dir, "claims.sqlite");
  const stack = await startLocalV4Stack();
  let server: RunningClaimServer | undefined;
  async function stop() {
    await server?.close();
    server = undefined;
  }
  t.after(async () => {
    await stop();
    await stack.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const communityId = keccak256(stringToHex("hold-community"));
  async function admit(tld: string) {
    const { scopeAuth: authorization } = await stack.admitTld({ tld, communityId, authTag: tld, scopeTag: tld });
    return { tld, authorization };
  }
  const reef = await admit("reef");
  const dock = await admit("dock");
  const proofsByTld = Object.fromEntries([reef, dock].map(({ tld, authorization }) => [tld, {
    async verifyNamespace() {
      return { namespaceAuthorizationHash: authorization.namespaceAuthorizationHash,
        validUntil: await stack.currentNow() + 3600n, finish: async () => {} };
    },
    async verifyScope() {
      return { evidenceHash: authorization.evidenceHash, validUntil: await stack.currentNow() + 3600n, finish: async () => {} };
    },
  }]));
  const config = {
    ...reef, sqlitePath, gas: gas("global"), host: new URL(stack.rpcUrl).hostname, port: 0,
    rpcUrl: stack.rpcUrl, source: stack.source, expectedSourceSha256: stack.expectedSourceSha256,
    maxSourceAgeSeconds: 900, timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 }, suggestMaxAttempts: 4,
  };
  async function start(tlds: PirateClaimServerTldConfig[] = [reef]) {
    await stop();
    server = await startPirateNameClaimServer({
      config: { ...config, tlds },
      proofsByTld, indexerIntervalSeconds: 0, startRecoveryOnLaunch: false,
      sourceOptions: async () => stack.sourceOptions(),
      authenticate: async () => ({ subjectId: "member", recipient: stack.accounts.memberA.address }),
      signGrant: async data => stack.accounts.grantSigner.signTypedData(data as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async tx => await stack.accounts.submitter.signTransaction(tx) as `0x02${string}`,
      afterBroadcast: async () => { await stack.settle(); },
    });
    return server;
  }
  function sql<T>(fn: (db: DatabaseSync) => T) {
    const db = new DatabaseSync(sqlitePath);
    try { return fn(db); } finally { db.close(); }
  }
  async function claim() {
    return fetch(server!.url + "/api/pirate-names/claims", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ tld: "dock", label: "anchor100", idempotencyKey: "restore-hold-anchor100", selectAsPrimary: false }),
    });
  }
  return { start, stop, reef, dock, config, dir, sql, claim };
}

test("a closed dynamic allowance masked by static gas stays retired after removing the override", async t => {
  const { start, reef, dock, sql, claim } = await fixture(t);
  const a = gas("dynamic");
  const first = await start();
  await first.addTld({ ...dock, gas: a });
  await first.setClaimsEnabled("dock", false);
  await start([reef, { ...dock, gas: gas("static") }]);
  const reopened = await start();
  await reopened.setClaimsEnabled("dock", true);
  assert.equal((await claim()).status, 503);
  sql(db => {
    assert.equal(db.prepare("SELECT count(*) n FROM pirate_v4_claim_budgets").get()?.n, 0);
    assert.throws(() => db.prepare("INSERT INTO pirate_v4_claim_budgets VALUES (?, '10', '0', 0, NULL)")
      .run(a.budgetBucket), /budget_retired/);
  });
  await start([reef, { ...dock, gas: a }]);
  assert.equal((await claim()).status, 503);
  await start([reef, { ...dock, gas: gas("fresh") }]);
  assert.equal((await claim()).status, 200);
});
