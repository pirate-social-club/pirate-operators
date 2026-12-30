import { amount } from "../packages/community/common.ts";
import { freshSignedGasPrice } from "../packages/community/post-limits.ts";
import {
  preparePosting,
  requirePayable,
  type PostingPorts,
} from "../packages/community/publication-posting.ts";
import type { ExternalOperation } from "../packages/community/publication-store.ts";

/** Wraps `ports.client.getGasPrice` so fresh post signatures carry the
 * `min(cap, max(2 * gasPrice, 0.002 gwei))` reserve while leaving zero or
 * over-cap quotes untouched so `payableFee` still refuses them without
 * claiming a nonce. Kept out of `packages/community/publication-posting.ts`
 * so reviewed managed Worker bundles stay byte-for-byte unchanged. */
export function postingWithGasReserve(ports: PostingPorts): PostingPorts {
  const client = ports.client;
  return {
    ...ports,
    client: new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === "getGasPrice") {
          return async () => {
            const quoted = await target.getGasPrice();
            const priceCap = amount(ports.bounds.maximumGasPrice);
            const maxGas = amount(ports.bounds.maximumGas);
            const totalCap = amount(ports.bounds.maximumTotalFee);
            const feeBoundPrice = maxGas > 0n ? totalCap / maxGas : priceCap;
            const reserveCap = feeBoundPrice < priceCap ? feeBoundPrice : priceCap;
            if (quoted <= 0n || quoted > priceCap || quoted >= reserveCap)
              return quoted;
            return freshSignedGasPrice(quoted, reserveCap);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  };
}

export function requirePayableWithReserve(
  operation: ExternalOperation,
  ports: PostingPorts,
) {
  return requirePayable(operation, postingWithGasReserve(ports));
}

export function preparePostingWithReserve(
  operation: ExternalOperation,
  ports: PostingPorts,
  beforeSign?: (maximumFee: string) => Promise<void>,
) {
  return preparePosting(operation, postingWithGasReserve(ports), beforeSign);
}
