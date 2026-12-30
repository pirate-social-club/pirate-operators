import type { D1Database } from "@cloudflare/workers-types";
import type { PirateClaimGasConfig, PirateNameClaimService } from "./pirate-name-claim-service.ts";

// One monitor per running server. A shared remainder is available to every TLD,
// but the projected counts are alternatives and cannot be added together.
export function createClaimAllowanceMonitor(
  db: D1Database,
  services: ReadonlyMap<string, PirateNameClaimService>,
  log: (line: string) => void,
) {
  const emitted = new Set<string>();

  function inspect(gas: PirateClaimGasConfig, reservedWei: bigint) {
    const { budgetBucket: bucket, budgetLimitWei: limitWei } = gas;
    const remainingWei = limitWei - reservedWei;
    const counts = new Map<string, bigint>();
    for (const [tld, { config }] of services) {
      const caps = config.gas;
      if (config.blockNewReservations || caps.budgetBucket !== bucket || caps.budgetLimitWei !== limitWei) continue;
      counts.set(tld, remainingWei / (caps.gasLimit * caps.maxFeePerGas));
    }
    if (!counts.size) return;
    const emit = (event: string) => {
      const key = event + bucket;
      if (emitted.has(key)) return;
      emitted.add(key);
      try {
        const line = JSON.stringify({
          event, bucket, limitWei: String(limitWei), reservedWei: String(reservedWei), remainingWei: String(remainingWei),
          wholeClaimsByTld: Object.fromEntries(Array.from(counts, ([tld, n]) => [tld, String(n)])),
        });
        void Promise.resolve(log(line)).catch(() => {});
      } catch { /* A broken log sink must not affect claims or suppress the other event. */ }
    };
    const capacities = [...counts.values()];
    if (remainingWei * 10n <= limitWei || capacities.some(n => n <= 1n)) emit("claim_server_allowance_low");
    if (capacities.every(n => n === 0n)) emit("claim_server_allowance_exhausted");
  }

  async function checkStored(onlyBucket?: PirateClaimGasConfig["budgetBucket"]) {
    const buckets = new Map<string, PirateClaimGasConfig>();
    for (const { config } of services.values()) {
      if (config.blockNewReservations || (onlyBucket && config.gas.budgetBucket !== onlyBucket)) continue;
      buckets.set(config.gas.budgetBucket, config.gas);
    }
    for (const gas of buckets.values()) await readBucket(gas);
  }

  async function readBucket(gas: PirateClaimGasConfig) {
    try {
      const row = await db.prepare("SELECT limit_wei, reserved_wei FROM pirate_v4_claim_budgets WHERE bucket=?")
        .bind(gas.budgetBucket).first<{ limit_wei: string; reserved_wei: string }>();
      const budgetLimitWei = row ? BigInt(row.limit_wei) : gas.budgetLimitWei;
      inspect({ ...gas, budgetLimitWei }, BigInt(row?.reserved_wei ?? 0));
    } catch { /* Advisory only. Reservation checks still enforce the durable limit. */ }
  }

  return { inspect, checkStored };
}
