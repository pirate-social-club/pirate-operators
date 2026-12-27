import { checkedSigningRequest, installationSigningPurpose } from "./web2-primary-signing.ts";
import { zeroHash, type Address, type Hex, type TypedDataDefinition } from "viem";
import { hashJson, insist } from "../../../packages/community/common.ts";
import type { SigningPurpose } from "../../../packages/community-setup/operator-signing-preflight.ts";
import type { Web2ActivationBatchData, Web2Wallet } from "../../../deploy/linux/web2-operator-inputs.ts";
import {
  MOSS_WINDOW_PROTOCOL,
  loopbackSigningOpener,
  mossSigningOrigin,
  mossSigningPurpose,
  signingWire,
  type MossWindowResponse,
} from "./web2-moss-window.ts";

// Tunnel measurements: 600 ms popup load, 2652 ms visible wallet; no direct
// ready timestamp (ready precedes wallet frame). 10s gives >3.7x margin.
const SIGNING_READY_TIMEOUT_MS = 10_000;

const hex32=(v:unknown):v is Hex=>typeof v==="string"&&/^0x[0-9a-f]{64}(?![\s\S])/.test(v);
const nonZeroHex32=(v:unknown):v is Hex=>hex32(v)&&v!==zeroHash;
const account=(v:unknown):v is Address=>typeof v==="string"&&/^0x[0-9a-f]{40}(?![\s\S])/.test(v)&&!/^0x0+$/.test(v);

export interface PublishingRequest { data: TypedDataDefinition; expectedController: Address; requestDigest: Hex }

/** Opener-only signing popup client with B4 reserved-popup + publishing guard
 * and bounded 10s readiness deadline. Kept separate from web2-moss-window.ts
 * so neither the managed publishing Worker pin nor the operator-signing Vite
 * closure digest (moss-signing.html -> web2-moss-window chunk) moves. */
export function createWeb2SigningWindow(config: {
  signingOrigin: string;
  timeoutMs?: number;
  readyTimeoutMs?: number;
}): Web2Wallet & {
  /** Approval 3. The click reserves the window, then `prepare` returns the exact
   * request. It does not run when the window was blocked. */
  /** `open` tells whether the owner still has the window open. */
  signPublishing(guard: { prepare(open: () => boolean): Promise<PublishingRequest>; checkCurrent(): void }): ReturnType<Web2Wallet["signTypedData"]>;
} {
  const signingOrigin = mossSigningOrigin(config.signingOrigin);
  const openerOrigin = loopbackSigningOpener(window.location.origin);
  const timeout = config.timeoutMs;
  if (timeout !== undefined) {
    insist(Number.isInteger(timeout) && timeout >= 100, "web2_wallet_timeout_invalid");
  }
  const readyTimeout =
    config.readyTimeoutMs ??
    (timeout !== undefined ? Math.min(SIGNING_READY_TIMEOUT_MS, timeout) : SIGNING_READY_TIMEOUT_MS);
  insist(
    Number.isInteger(readyTimeout) && readyTimeout >= 100 && (timeout === undefined || readyTimeout <= timeout),
    "web2_wallet_timeout_invalid",
  );

  function request(
    input:
      | { kind: "typed"; data: TypedDataDefinition; expectedController: Address; requestDigest: Hex }
      | { kind: "activation-batch"; data: Web2ActivationBatchData; expectedController: Address; requestDigest: Hex }
      | { kind: "connect-another"; before?: () => Promise<void> }
      | { kind: "publishing"; prepare(open: () => boolean): Promise<PublishingRequest>; checkCurrent(): void }
      | null,
  ): Promise<MossWindowResponse> {
    const channel = ("0x" + Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("")) as Hex;
    const another = input?.kind === "connect-another" ? input : undefined;
    const publishing = input?.kind === "publishing" ? input : undefined;
    const signing = input?.kind === "typed" || input?.kind === "activation-batch" ? input : null;
    const disconnect = another ? { disconnect: true } : null;
    const purpose: SigningPurpose = publishing
      ? "owner-authorization"
      : !signing
      ? "connect"
      : signing.kind === "activation-batch"
        ? "community-activation"
        : installationSigningPurpose(signingWire(signing.data), signing.expectedController);
    const checked = (signed: PublishingRequest | typeof signing) =>
      checkedSigningRequest(
        {
          protocol: MOSS_WINDOW_PROTOCOL,
          kind: "request",
          channel,
          purpose,
          network: "testnet",
          expectedController: signed?.expectedController ?? null,
          data: signed ? signingWire(signed.data) : disconnect,
          requestDigest:
            signed?.requestDigest ??
            hashJson({ purpose: "connect", network: "testnet", channel, openerOrigin, signingOrigin, ...disconnect }),
        },
        openerOrigin,
        signingOrigin,
      );
    // Approval 3 has its request only after `prepare`. Nothing is sent before that.
    let prepared = publishing ? undefined : checked(signing);
    let popup: Window | null = null;
    let settled = false;
    let sent = false;
    let readyDeadline: ReturnType<typeof setTimeout> | undefined;
    let finish!: (value: MossWindowResponse) => void;
    const base = {
      protocol: MOSS_WINDOW_PROTOCOL as typeof MOSS_WINDOW_PROTOCOL,
      kind: "response" as const,
      channel,
      purpose,
      network: "testnet" as const,
      requestDigest: prepared?.requestDigest ?? zeroHash,
    };
    const review = publishing
      ? {
          async beforeNavigation() {
            const signed = structuredClone(await publishing.prepare(current));
            insist(
              mossSigningPurpose(signingWire(signed.data), signed.expectedController) === purpose,
              "web2_wallet_request_invalid",
            );
            prepared = checked(signed);
            base.requestDigest = prepared.requestDigest;
          },
          checkCurrent: () => publishing.checkCurrent(),
        }
      : another?.before ? { beforeNavigation: another.before, checkCurrent() {} } : undefined;
    let rejectReview!: (error: unknown) => void;
    const result = new Promise<MossWindowResponse>((resolve, reject) => {
      const dispose = () => {
        if (settled) return false;
        settled = true;
        window.removeEventListener("message", receive);
        window.removeEventListener("pagehide", cancelled);
        clearTimeout(deadline);
        clearTimeout(readyDeadline);
        clearInterval(closed);
        popup?.close();
        return true;
      };
      finish = (value) => {
        if (dispose()) resolve(value);
      };
      // Keep the original HTTP error so an ended pairing takes priority.
      rejectReview = (error) => {
        if (dispose()) reject(error);
      };
    });
    function cancelled() {
      finish({ ...base, status: "cancelled" });
    }
    function current() {
      if (settled) return false;
      try {
        review?.checkCurrent();
      } catch (error) {
        rejectReview(error);
        return false;
      }
      if (popup?.closed) {
        cancelled();
        return false;
      }
      return true;
    }
    const fail = (code: string) => finish({ ...base, status: "error", code });
    function receive(event: MessageEvent) {
      if (!prepared || event.source !== popup || event.origin !== signingOrigin || !current()) return;
      const v = event.data;
      if (v?.protocol !== MOSS_WINDOW_PROTOCOL) return;
      if (v.kind === "ready") {
        clearTimeout(readyDeadline);
        if (!sent) {
          sent = true;
          popup!.postMessage(prepared, signingOrigin);
        }
        return;
      }
      if (!sent || v.kind !== "response" || v.channel !== channel) return;
      if (v.requestDigest !== prepared.requestDigest || v.purpose !== purpose || v.network !== "testnet") {
        return fail("web2_wallet_window_protocol_changed");
      }
      if (v.status === "cancelled") return finish({ ...base, status: "cancelled" });
      if (v.status === "error") {
        return fail(typeof v.code === "string" && /^web2_wallet_[a-z_]{1,80}$/.test(v.code) ? v.code : "web2_wallet_unavailable");
      }
      if (purpose === "connect" && v.status === "connected" && account(v.address)) {
        return finish({ ...base, status: "connected", address: v.address });
      }
      if (
        purpose === "community-activation" &&
        v.status === "executed" &&
        v.address === prepared.expectedController &&
        account(v.address) &&
        nonZeroHex32(v.transactionHash)
      ) {
        return finish({ ...base, status: "executed", address: v.address, transactionHash: v.transactionHash });
      }
      if (
        purpose !== "connect" &&
        purpose !== "community-activation" &&
        v.status === "signed" &&
        v.address === prepared.expectedController &&
        account(v.address) &&
        typeof v.signature === "string" &&
        /^0x(?:[a-fA-F0-9]{2}){1,16384}(?![\s\S])/.test(v.signature)
      ) {
        return finish({ ...base, status: "signed", address: v.address, signature: v.signature });
      }
      fail("web2_wallet_window_protocol_changed");
    }
    const url = signingOrigin + "/operator-signing?openerOrigin=" + encodeURIComponent(openerOrigin);
    // No default 30-minute cutoff after ready: wait for operator decision, window close, or publishing checkCurrent.
    const deadline = timeout !== undefined ? setTimeout(() => fail("web2_wallet_window_timeout"), timeout) : undefined;
    const armReady = () => {
      // Preserve shorter explicit timeoutMs priority (e.g. 1000ms tests expect web2_wallet_window_timeout).
      if (config.readyTimeoutMs === undefined && timeout !== undefined && timeout <= SIGNING_READY_TIMEOUT_MS) return;
      readyDeadline = setTimeout(() => {
        if (!sent) fail("web2_wallet_signing_unavailable");
      }, readyTimeout);
    };
    const closed = setInterval(current, 100);
    window.addEventListener("pagehide", cancelled);
    try {
      popup = window.open(review ? "about:blank" : url, "_blank", "popup,width=520,height=760");
      if (!popup) fail("web2_wallet_popup_blocked_retry");
      else if (!review) {
        window.addEventListener("message", receive);
        armReady();
      } else {
        // Keep user activation on the click, but expose no request or signing
        // URL until the paired read authenticates the displayed preparation.
        const reserved = popup;
        const original = reserved.document;
        if (publishing) {
          original.title = "Preparing…";
          original.documentElement.style.cssText = "color-scheme:dark;background:#111;color:#eee;font:16px system-ui";
          original.body.style.cssText = "display:grid;min-height:100vh;margin:0;place-items:center";
          original.body.textContent = "Preparing…";
        }
        void review
          .beforeNavigation()
          .then(() => {
            if (!current()) return;
            if (reserved.document !== original || reserved.opener !== window || reserved.location.href !== "about:blank") {
              return cancelled();
            }
            window.addEventListener("message", receive);
            reserved.location.replace(url);
            armReady();
          })
          .catch(rejectReview);
      }
    } catch {
      fail("web2_wallet_popup_blocked_retry");
    }
    return result;
  }

  function connected(r: MossWindowResponse) {
    if (r.status !== "connected") {
      throw Error(
        r.status === "cancelled"
          ? "web2_wallet_window_cancelled"
          : r.status === "error"
            ? r.code
            : "web2_wallet_window_protocol_changed",
      );
    }
    return { address: r.address, network: "testnet" as const };
  }
  const signature = (r: MossWindowResponse) =>
    r.status === "signed"
      ? { status: "success" as const, signature: r.signature }
      : r.status === "cancelled"
        ? { status: "cancelled" as const }
        : { status: "error" as const, code: r.status === "error" ? r.code : "web2_wallet_window_protocol_changed" };
  return {
    signPublishing: (guard) => request({ kind: "publishing", ...guard }).then(signature),
    connect: () => request(null).then(connected),
    connectAnother: (before) => request({ kind: "connect-another", before }).then(connected),
    signTypedData(input) {
      try {
        return request({ kind: "typed", ...structuredClone(input) }).then(signature);
      } catch {
        return Promise.resolve({ status: "error", code: "web2_wallet_request_invalid" });
      }
    },
    sendActivationBatch(input) {
      try {
        return request({ kind: "activation-batch", ...structuredClone(input) }).then((r) =>
          r.status === "executed"
            ? { status: "success" as const, transactionHash: r.transactionHash }
            : r.status === "cancelled"
              ? { status: "cancelled" as const }
              : { status: "error" as const, code: r.status === "error" ? r.code : "web2_wallet_window_protocol_changed" },
        );
      } catch {
        return Promise.resolve({ status: "error", code: "web2_wallet_request_invalid" });
      }
    },
  };
}
