import type { CommunityDependencies, CommunityEnv } from "./community-application.ts";

import { createSwarmLiveTransport, publicationConfiguration } from "./community-live-swarm.ts";
import { liveOrders, type LiveOrderQuote } from "./community-live-evidence.ts";
import { livePaidReaders, paidLiveIssuer } from "./live-paid-readers.ts";

/** Called only after the Linux Web2 deployment and its original have been checked. */
export function withInstalledPaidLive(
  path: string,
  env: CommunityEnv,
  ports: CommunityDependencies,
  runtime: NonNullable<CommunityDependencies["releaseRuntime"]>,
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = fetch,
): CommunityDependencies {
  if (path !== "/api/session" && !path.startsWith("/api/live/") &&
      !path.startsWith("/api/public/live/") && !path.startsWith("/api/public/live-payment/")) return ports;
  const selected = publicationConfiguration(env);
  if (!selected || !("paidOwner" in selected) || "LIVE_PAYMENT_STATUS" in env) return ports;
  const { paidOwner } = selected;
  const now = ports.now ?? Date.now;
  try {
    const host = new URL(selected.nodeUrl).hostname;
    function rpc(value: string | undefined) {
      if (!value) throw new Error("invalid_live_rpc_config");
      const url = new URL(value);
      if (url.origin !== value || url.hostname === host) throw new Error("invalid_live_rpc_config");
      return value;
    }
    const issuer = paidLiveIssuer(selected, fetchImpl);
    const { source, quote } = livePaidReaders({
      endpoints: [rpc(env.LIVE_PAID_RPC_A), rpc(env.LIVE_PAID_RPC_B)],
      getIssuer: issuer.getIssuer, now, fetchImpl,
    });
    const { admission } = liveOrders(env.DB, paidOwner, source, now);
    const liveOrderQuote: LiveOrderQuote = async scope => {
      const [node, terms] = await Promise.all([issuer.status(), quote(scope)]);
      if (node.owner !== scope.owner || Math.abs(node.syncedBlock - (terms.first - 1)) > 12)
        throw new Error("live_order_unavailable");
      return terms;
    };
    // One writer for the request. Never reuse another request's waitUntil.
    let writer: ReturnType<typeof createSwarmLiveTransport> | undefined;
    return {
      ...ports, liveOrderQuote,
      liveStartAdmission: {
        ...admission,
        async canOffer(binding, order) {
          // A previously issued link can outlive the writer, a price change,
          // or a mined payment which the host has not yet observed.
          const [fresh, observed] = await Promise.all([
            liveOrderQuote({ ...binding, owner: paidOwner, payer: order.payer }),
            source.observe(order, null),
          ]);
          if (observed) return false;
          if (fresh.perChunk !== order.perChunk || fresh.first < order.first || fresh.first > order.last)
            throw new Error("live_order_unavailable");
          return true;
        },
      },
      releaseRuntime(config) {
        const authorized = runtime(config);
        writer ??= createSwarmLiveTransport(env.DB, env.MEDIA, selected, {
          recoverOnStart: false, waitUntil: env.LIVE_WAIT_UNTIL,
        });
        return { ...authorized, liveTransport: writer };
      },
    };
  } catch {
    // Paid settings remain present. Sessions hide the host action and the
    // authenticated API refuses requests without the matching reader.
    return ports;
  }
}
