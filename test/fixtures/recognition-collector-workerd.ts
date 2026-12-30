import { BaseError, HttpRequestError, parseAbi } from "viem";
import { batchedReadClient } from "../../packages/community/chain-batch-limits.ts";
import { CommunityError, hashJson, insist } from "../../packages/community/common.ts";
import type { CommunityConfig } from "../../packages/community/config-manifest.ts";
import type { CollectorSelection } from "../../packages/recognition/collector-channel.ts";
import { collectorClient, collectorFetch, type CollectorCheck } from "../../services/collector-operations.ts";
import type { CommunityDeploymentProfile } from "../../services/community-deployment-profile.ts";
import { ownerSongRuntime, type FirstSongRuntimeEnv } from "../../services/first-song-runtime.ts";
import { linuxRecognitionCollector } from "../../services/linux-recognition-collector.ts";

// Same synthetic binding as recognition-community, on the site's own D1.
export function accountFence(db: D1Database) {
  return async (account: string, wallet: string, author: string) => {
    const row = await db.withSession("first-primary").prepare(`SELECT a.account_id FROM community_accounts a
      JOIN credential_bindings b ON b.account_id=a.account_id WHERE a.account_id=? AND a.author_id=?
      AND b.namespace='moss' AND b.network=6343 AND b.subject=?`).bind(account, author, wallet).first();
    insist(row, "owner_account_fence_changed", 403);
  };
}

function statusOf(error: unknown) {
  if (error instanceof CommunityError) return error.status;
  const http = error instanceof BaseError && error.walk(cause => cause instanceof HttpRequestError);
  return http instanceof HttpRequestError ? http.status : undefined;
}

export default {
  async fetch(request: Request, env: FirstSongRuntimeEnv & { LOCAL: string }) {
    const { config, selection, deployment, batch } = await request.json() as {
      config: CommunityConfig; selection: CollectorSelection; deployment: CommunityDeploymentProfile; batch: boolean;
    };
    let attempts = 0, verified = 0, atClaim = 0, reservations = 0, stale = 0, sends = 0;
    const refusals: (number | undefined)[] = [];
    // One URL per logical read, including every internal retry of that read.
    async function currentConfiguration(check: CollectorCheck = () => {}) {
      const guarded = collectorFetch(check);
      const client = collectorClient(batchedReadClient(undefined, env.LOCAL + "/rpc/" + ++attempts,
        async (input, init) => {
          const response = await guarded(input, init);
          if (response.status === 403) {
            // Only cut the unfinished HTTP body once workerd has the headers.
            await fetch(env.LOCAL + "/cut", { redirect: "manual", signal: check.signal });
          }
          return response;
        }), check);
      const digest = client.readContract({
        address: config.directory, abi: parseAbi(["function configurationHash() view returns (bytes32)"]),
        functionName: "configurationHash",
      });
      const results = await Promise.allSettled(batch ? [digest, client.getChainId()] : [digest]);
      for (const result of results) if (result.status === "rejected") refusals.push(statusOf(result.reason));
      const values = results.map(result => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
      });
      check();
      insist(values[0] === hashJson(config) && (!batch || values[1] === config.chainId), "fixture_configuration_changed", 403);
      verified++;
      return config;
    }
    const fence = accountFence(env.DB);
    const catalog = ownerSongRuntime({ ...env, CATALOG_ACCOUNT_FENCE(...args) {
      if (verified <= atClaim) stale++;
      return fence(...args);
    } }, config, currentConfiguration, undefined, deployment).catalog!;
    const owner = linuxRecognitionCollector(), lease = new AbortController();
    const admission = {
      selection,
      ports: { ...catalog, authorizeRecognition(...args: Parameters<typeof catalog.authorizeRecognition>) {
        if (verified <= atClaim) stale++;
        reservations++;
        return catalog.authorizeRecognition(...args);
      } },
      async send(outgoing: Request) {
        sends++;
        const url = new URL(outgoing.url);
        insist(url.origin === selection.serviceOrigin && outgoing.redirect === "manual", "unexpected_destination");
        outgoing.headers.set("x-fixture-verified", String(verified));
        const response = await fetch(new Request(env.LOCAL + url.pathname, outgoing), { redirect: "manual" });
        if (url.pathname.split("/")[4] === "collect" && response.status === 200) atClaim = verified;
        return response;
      },
    };
    const lifetime = owner.start(lease.signal, admission);
    const control = new AbortController();
    const stop = fetch(env.LOCAL + "/stop", { redirect: "manual", signal: control.signal }).then(() => lease.abort());
    const counts = () => ({ reservations, attempts, verified, stale, sends, refusals });
    try {
      await Promise.race([lifetime, stop]);
      await lifetime;
      return Response.json({ ...counts(), stopped: lease.signal.aborted });
    } catch (error) {
      const before = sends, reads = attempts;
      const retained = owner.start(lease.signal, admission) === lifetime;
      // Leave this same lease live beyond the first retry delay.
      await new Promise(resolve => setTimeout(resolve, 350));
      return Response.json({ ...counts(), retained, stopped: lease.signal.aborted,
        laterSends: sends - before, laterReads: attempts - reads, status: statusOf(error),
        code: error instanceof CommunityError ? error.code : undefined, message: String(error) });
    } finally {
      control.abort();
      lease.abort();
      await owner.stop();
    }
  },
};
