import { check } from "../../packages/protocol/index.ts";

export interface PilotRpc {
  request(method: string, params: unknown[]): Promise<unknown>;
}
const METHODS = [
  "eth_chainId",
  "eth_getBlockByNumber",
  "eth_getTransactionCount",
  "eth_getBalance",
  "eth_getCode",
  "eth_getStorageAt",
  "eth_estimateGas",
  "eth_call",
  "eth_getTransactionReceipt",
  "eth_getTransactionByHash",
  "eth_sendRawTransaction",
];
export function boundedPilotRpc(
  url: string,
  deadlineMs: number,
  maxBytes = 1048576,
): PilotRpc {
  const parsed = new URL(url);
  check(
    ["https:", "http:"].includes(parsed.protocol) &&
      !parsed.username &&
      !parsed.password &&
      Number.isSafeInteger(deadlineMs) &&
      Number.isSafeInteger(maxBytes) &&
      maxBytes > 0 &&
      maxBytes <= 2097152,
    "pilot_rpc_configuration_invalid",
  );
  let sequence = 0;
  return {
    async request(method, params) {
      check(
        METHODS.includes(method) && Date.now() < deadlineMs,
        "pilot_rpc_scope_expired",
      );
      const id = ++sequence,
        controller = new AbortController(),
        timer = setTimeout(
          () => controller.abort(),
          Math.min(25000, deadlineMs - Date.now()),
        );
      try {
        const response = await fetch(url, {
          method: "POST",
          redirect: "error",
          signal: controller.signal,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        });
        check(response.ok && response.body, "pilot_rpc_unavailable");
        const reader = response.body.getReader(),
          chunks: Uint8Array[] = [];
        let size = 0;
        try {
          for (;;) {
            const part = await reader.read();
            if (part.done) break;
            size += part.value.byteLength;
            check(
              size <= maxBytes && Date.now() < deadlineMs,
              "pilot_rpc_response_bound",
            );
            chunks.push(part.value);
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const part of chunks) {
          bytes.set(part, offset);
          offset += part.length;
        }
        const body = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        );
        check(
          body.jsonrpc === "2.0" &&
            body.id === id &&
            !body.error &&
            Object.hasOwn(body, "result") &&
            Date.now() < deadlineMs,
          "pilot_rpc_unavailable",
        );
        return body.result;
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    },
  };
}
