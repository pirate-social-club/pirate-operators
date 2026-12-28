import type { CommunityDependencies, CommunityEnv } from "./community-application.ts";

import { CommunityError } from "../packages/community/common.ts";
import { invalidPaidWriter } from "./community-live-writer.ts";
import { createSwarmLiveTransport, publicationConfiguration, type LiveConfigEnvironment } from "./community-live-swarm.ts";
import { liveOrders, type LiveOrderQuote } from "./community-live-evidence.ts";
import { livePaidReaders, paidLiveIssuer } from "./live-paid-readers.ts";
import { minimumCheckoutBlocks } from "./live-order-quote.ts";

function settled<T>(result: PromiseSettledResult<T>) {
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

/** Called only after the Linux Web2 deployment and its original have been checked. */
export function withInstalledPaidLive(
  path: string,
  env: CommunityEnv & LiveConfigEnvironment,
  ports: CommunityDependencies,
  runtime: NonNullable<CommunityDependencies["releaseRuntime"]>,
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = fetch,
): CommunityDependencies {
  if (path !== "/api/session" && path !== "/api/named/session" && !path.startsWith("/api/live/") &&
      !path.startsWith("/api/public/live/") && !path.startsWith("/api/public/live-payment/")) return ports;
  const selected = publicationConfiguration(env);
  if ("LIVE_PRIVATE_WRITER" in env) {
    const route = selected && "paidOwner" in selected && selected.privateWriter;
    const deployment = ports.deployment;
    if (!route || "LIVE_PAYMENT_STATUS" in env || deployment?.schema !== "pirate.community-deployment/2" ||
        deployment.origin !== route.origin || deployment.directoryProfile.communityId !== route.communityId ||
        deployment.directoryProfile.installationId !== route.installationId) invalidPaidWriter();
  }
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
    const issuer = paidLiveIssuer(selected, selected.privateWriter?.fetch ?? fetchImpl);
    const { source, quote } = livePaidReaders({
      endpoints: [rpc(env.LIVE_PAID_RPC_A), rpc(env.LIVE_PAID_RPC_B)],
      getIssuer: issuer.getIssuer, now, fetchImpl,
    });
    const { admission } = liveOrders(env.DB, paidOwner, source, now);
    const requireWritable = () => issuer.bindingsReady().catch(() => {
      throw new CommunityError("live_disk_unknown", 503);
    });
    const liveOrderQuote: LiveOrderQuote = async scope => {
      // Report the writer first. Waiting for a quote cannot repair it.
      const [status, writable, quoted] = await Promise.allSettled([
        issuer.status(), requireWritable(), quote(scope),
      ]);
      settled(writable);
      const node = settled(status);
      const terms = settled(quoted);
      if (node.owner !== scope.owner || Math.abs(node.syncedBlock - (terms.first - 1)) > 12)
        throw new Error("live_order_unavailable");
      return terms;
    };
    // One writer for the request. Never reuse another request's waitUntil.
    let writer: ReturnType<typeof createSwarmLiveTransport> | undefined;
    const liveWriter = () => writer ??= createSwarmLiveTransport(env.DB, env.MEDIA, selected, {
      recoverOnStart: false, waitUntil: env.LIVE_WAIT_UNTIL,
    });
    return {
      ...ports, liveOrderQuote, liveWriter,
      liveStartAdmission: {
        ...admission,
        async paymentSeen(order) {
          return !!await source.observe(order, null);
        },
        async canOffer(binding, order) {
          // A previously issued link can outlive the writer, a price change,
          // or a mined payment which the host has not yet observed.
          const [quoted, payment] = await Promise.allSettled([
            liveOrderQuote({ ...binding, owner: paidOwner, payer: order.payer }),
            source.observe(order, null),
          ]);
          // Settle the payment question first. Never ask a payer to wait or
          // come back for an order which may already have been paid.
          if (settled(payment)) return false;
          const fresh = settled(quoted);
          // Only recheck the lifetime. The sponsor approved the original
          // amount, and the receipt must still match the exact order bytes.
          if (BigInt(order.perChunk) < BigInt(fresh.pricePerBlock) * minimumCheckoutBlocks)
            throw new CommunityError("live_quote_changed", 409);
          if (fresh.first < order.first || fresh.first > order.last)
            throw new Error("live_order_unavailable");
          return true;
        },
      },
      releaseRuntime(config) {
        const authorized = runtime(config);
        return { ...authorized, liveTransport: liveWriter() };
      },
    };
  } catch {
    if ("LIVE_PRIVATE_WRITER" in env) invalidPaidWriter();
    // Paid settings remain present. Sessions hide the host action and the
    // authenticated API refuses requests without the matching reader.
    return ports;
  }
}
