// Run the shipped registrar against the same disposable chain, signed site
// and pinned documents as the Wizard. The test process holds the Anvil key.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Miniflare } from "../../harness/local-miniflare.ts";
import { createPublicClient, http, type Hex, type LocalAccount } from "viem";
import type { HostedPolicy } from "../../packages/community/hosted-enrollment.ts";
import { createHostedEnrollmentService } from "../../services/hosted-community-enrollment.ts";

export async function pairedEnrollment(input: {
  rpc: string;
  policy: HostedPolicy;
  registrar: Pick<LocalAccount, "address" | "signTransaction">;
  communityId: Hex;
  origin: string;
  configuration: (uri: string) => Promise<Response>;
  ingress: (path: string, init: RequestInit) => Promise<Response>;
}) {
  const { policy } = input;
  assert.match(input.rpc, /^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/);
  assert.equal(policy.serviceOrigin, "https://registrar.activation.invalid");
  assert.equal(policy.deployment.chainId, 6343);
  assert.equal(policy.registrar, input.registrar.address.toLowerCase());
  assert.equal(policy.controllerInitialWei, "0");
  assert.equal(policy.publisherInitialWei, "0");
  const client = createPublicClient({
    transport: http(input.rpc, { retryCount: 0, fetchOptions: { redirect: "error" } }),
    cacheTime: 0,
  });
  assert.equal(await client.getChainId(), 6343);
  const mf = new Miniflare({
    modules: true, compatibilityDate: "2026-08-06",
    script: "export default { fetch() { return new Response(null, {status: 404}) } }",
    d1Databases: { DB: "paired-enrollment" },
  });
  try {
    const db = await mf.getD1Database("DB");
    const sql = await readFile(new URL("../../packages/community/schema/hosted-enrollment.sql", import.meta.url), "utf8");
    await db.batch(sql.replace(/--[^\n]*/g, "").split(";").map((s) => s.trim()).filter(Boolean).map((s) => db.prepare(s)));
    let signed = 0;
    let readbacks = 0;
    let readbackError: unknown;
    let replay: Request | undefined;
    const serve = createHostedEnrollmentService({
      client, policy, db, now: () => Math.floor(Date.now() / 1000),
      readConfiguration: input.configuration,
      async readInstallation(resource, init) {
        try {
          const request = new Request(resource, init);
          const url = new URL(request.url);
          assert.equal(url.origin, input.origin);
          assert.equal(url.pathname, "/.well-known/pirate-community.json");
          assert.equal(url.searchParams.get("communityId"), input.communityId);
          assert.equal(request.method, "GET");
          assert.equal(request.redirect, "manual");
          assert.equal(request.cache, "no-store");
          const response = await input.ingress(url.pathname + url.search, { headers: request.headers, signal: request.signal });
          assert.equal(response.status, 200);
          readbacks++;
          return response;
        } catch (error) {
          // The service maps all transport errors to a generic 503.
          readbackError = error;
          throw error;
        }
      },
      registrar: {
        address: policy.registrar,
        async signTransaction(transaction) {
          assert.equal(readbacks, 1);
          assert.equal(transaction.chainId, 6343);
          assert.equal(transaction.nonce, 0);
          assert.equal(transaction.value, 0n);
          assert.equal(transaction.to, policy.deployment.directory);
          assert.equal(transaction.maxPriorityFeePerGas, 0n);
          assert.equal(++signed, 1);
          return input.registrar.signTransaction(transaction);
        },
      },
      funder: {
        address: policy.funder,
        async signTransaction() { throw Error("paired_funding_forbidden"); },
      },
    });
    const transport: typeof fetch = async (resource, init) => {
      const request = new Request(resource, init);
      const url = new URL(request.url);
      assert.equal(url.origin, policy.serviceOrigin);
      if (url.pathname === "/redeem") {
        assert.equal(request.method, "POST");
        assert.equal(replay, undefined);
        replay = new Request(request.url, {
          method: request.method, headers: request.headers, body: await request.clone().arrayBuffer(),
        });
      }
      const reply = await serve(request);
      if (readbackError) throw readbackError;
      if (!reply.ok) {
        const { error } = await reply.clone().json().catch(() => ({ error: "non_json" })) as { error: string };
        console.error(JSON.stringify({ event: "paired-registrar-error", path: url.pathname, status: reply.status, error }));
      }
      return reply;
    };
    return {
      transport,
      close: () => mf.dispose(),
      async verify(enrollmentId: Hex, transactionHash: Hex) {
        assert.ok(replay);
        const duplicate = await serve(replay);
        assert.equal(duplicate.status, 200);
        const status = await duplicate.json() as { enrollmentId: string; operations: { transactionHash: string }[] };
        assert.equal(status.enrollmentId, enrollmentId);
        assert.deepEqual(status.operations.map((op) => op.transactionHash), [transactionHash]);
        const rows = await db.prepare(
          "SELECT enrollment_id, kind, state, nonce, attempts, tx_hash FROM hosted_operations",
        ).all();
        assert.deepEqual(rows.results, [{
          enrollment_id: enrollmentId, kind: "registration", state: "consumed",
          nonce: 0, attempts: 1, tx_hash: transactionHash,
        }]);
        assert.equal(signed, 1);
        assert.equal(readbacks, 1);
        assert.equal(await client.getTransactionCount({ address: policy.registrar, blockTag: "pending" }), 1);
        console.log(JSON.stringify({
          event: "paired-registration-verified", communityId: input.communityId, transactionHash, readbacks, signed, attempts: 1,
        }));
      },
    };
  } catch (error) {
    await mf.dispose();
    throw error;
  }
}
