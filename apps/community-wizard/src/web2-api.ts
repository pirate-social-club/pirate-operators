import { httpsOrigin } from "../../../packages/community/manifest-core.ts";
import { web2RequestTimeoutMs } from "../../../packages/community-setup/web2-request-timeout.ts";
import { Web2TransportError } from "./setup/setup-failure.ts";
import {
  SESSION_REMAINING_HEADER,
  parseSessionRemainingSeconds,
} from "./setup/session-status.ts";
import type {
  Web2ActionView,
  Web2WizardView,
} from "../server/web2-setup.ts";
export type { Web2WizardView };
export interface Web2Snapshot {
  available: true;
  csrf: string;
  /** The action view: storage action replies carry their typed outcome here,
   * part of the public contract rather than a cast. */
  view: Web2ActionView;
  /** Remaining paired-session lifetime from X-Pirate-Session-Remaining-Seconds, when present. */
  sessionRemainingSeconds?: number;
  /** Server Unix time in seconds from X-Pirate-Server-Time-Seconds, when present. */
  serverTimeSeconds?: number;
}
export type Web2Action =
  | "signing-preflight"
  | "prepare"
  | "resume-prepare"
  | "authorize"
  | "approval-renew"
  | "redeem"
  | "registration-status"
  | "reconcile"
  | "topup"
  | "publishing-prepare"
  | "publishing-authorize"
  | "publishing-attach"
  | "publishing-reconcile"
  | "publishing-renewal-review"
  | "publishing-renewal-prepare"
  | "publishing-renewal-request"
  | "publishing-renewal-authorize"
  | "publishing-renewal-attach"
  | "publishing-renewal-reconcile"
  | "activation-prepare"
  | "activation-confirm"
  | "activation-reconcile"
  | "installation-prepare"
  | "install"
  | "installation-reselect"
  | "installation-status"
  | "installation-observe"
  | "storage-save"
  | "storage-check"
  | "storage-reconcile"
  | "speech-save"
  | "speech-check"
  | "speech-reconcile"
  | "telegram-connect"
  | "telegram-check"
  | "telegram-disconnect"
  | "telegram-skip"
  | "identity-save"
  | "selection-clear"
  | "dns-select"
  | "dns-clear"
  | "dns-check"
  | "ens-refresh"
  | "ens-select"
  | "ens-publish"
  | "ens-check"
  | "coin-refresh"
  | "coin-estimate"
  | "coin-keep"
  | "coin-skip"
  | "coin-funds"
  | "coin-forget"
  | "coin-prepare-launch"
  | "coin-confirm-launch"
  | "coin-set-rules"
  | "coin-delivery-pause"
  | "coin-delivery-resume"
  | "coin-delivery-reconcile"
  | "coin-return-check";
const actions: readonly string[] = [
  "signing-preflight",
  "prepare",
  "resume-prepare",
  "authorize",
  "approval-renew",
  "redeem",
  "registration-status",
  "reconcile",
  "topup",
  "publishing-prepare",
  "publishing-authorize",
  "publishing-attach",
  "publishing-reconcile",
  "publishing-renewal-review",
  "publishing-renewal-prepare",
  "publishing-renewal-request",
  "publishing-renewal-authorize",
  "publishing-renewal-attach",
  "publishing-renewal-reconcile",
  "activation-prepare",
  "activation-confirm",
  "activation-reconcile",
  "installation-prepare",
  "install",
  "installation-reselect",
  "installation-status",
  "installation-observe",
  "storage-save",
  "storage-check",
  "storage-reconcile",
  "speech-save",
  "speech-check",
  "speech-reconcile",
  "telegram-connect",
  "telegram-check",
  "telegram-disconnect",
  "telegram-skip",
  "identity-save",
  "selection-clear",
  "dns-select",
  "dns-clear",
  "dns-check",
  "ens-refresh",
  "ens-select",
  "ens-publish",
  "ens-check",
  "coin-refresh",
  "coin-estimate",
  "coin-keep",
  "coin-skip",
  "coin-funds",
  "coin-forget",
  "coin-prepare-launch",
  "coin-confirm-launch",
  "coin-set-rules",
  "coin-delivery-pause",
  "coin-delivery-resume",
  "coin-delivery-reconcile",
  "coin-return-check",
];
const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
export function createWeb2WizardClient(
  transport: typeof fetch = (...args) => globalThis.fetch(...args),
) {
  async function request(
    action?: Web2Action,
    input: Record<string, unknown> = {},
    current?: Web2Snapshot,
  ): Promise<Web2Snapshot> {
    if (
      action &&
      (!actions.includes(action) ||
        !current ||
        !/^[a-f0-9]{64}$/.test(current.csrf))
    )
      throw Error("Reload the original paired runner before continuing.");
    const bytes = JSON.stringify({
      ...input,
      ...(action ? { revision: current!.view.revision } : {}),
    });
    if (new TextEncoder().encode(bytes).length > 196608)
      throw Error("This request exceeds the setup limit.");
    const method = action ? "POST" : "GET";
    const path = "/api/web2/" + (action ?? "state");
    let response: Response;
    try {
      response = await transport(path, {
        method,
        credentials: "same-origin",
        cache: "no-store",
        headers: action
          ? {
              "Content-Type": "application/json",
              "X-Wizard-Token": current!.csrf,
            }
          : {},
        ...(action ? { body: bytes } : {}),
        signal: AbortSignal.timeout(web2RequestTimeoutMs(method, path)),
      });
    } catch {
      throw new Web2TransportError(
        "The server’s answer got lost. Reload the page.",
      );
    }
    if (!response.body)
      throw Object.assign(
        Error("The server’s answer was incomplete. Try again."),
        { status: response.status },
      );
    const reader = response.body.getReader(),
      chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        let part: ReadableStreamReadResult<Uint8Array>;
        try {
          part = await reader.read();
        } catch {
          throw new Web2TransportError(
            "The server’s answer got lost. Reload the page.",
            response.ok ? undefined : response.status,
          );
        }
        if (part.done) break;
        size += part.value.length;
        if (size > 262144) {
          await reader.cancel();
          throw Error("The runner response exceeds the setup limit.");
        }
        chunks.push(part.value);
      }
    } finally {
      reader.releaseLock();
    }
    const all = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      all.set(c, at);
      at += c.length;
    }
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(all));
    } catch {
      throw Object.assign(
        Error("The server’s answer was incomplete. Try again."),
        { status: response.status },
      );
    }
    if (!response.ok)
      throw Object.assign(
        Error(
          record(value) && typeof value.error === "string"
            ? value.error
            : "This step didn’t finish. Try again.",
        ),
        {
          status: response.status,
          code: record(value) && typeof value.code === "string" ? value.code : undefined,
          ...(record(value) && value.reason === "safe_block_stale"
            ? { cause: { reason: "safe_block_stale" as const } }
            : {}),
        },
      );
    if (
      !record(value) ||
      value.available !== true ||
      typeof value.csrf !== "string" ||
      !/^[a-f0-9]{64}$/.test(value.csrf) ||
      !record(value.view) ||
      value.view.schema !== "pirate.web2-wizard-view/1" ||
      !Number.isSafeInteger(value.view.revision) ||
      typeof value.view.phase !== "string" ||
      typeof value.view.busy !== "boolean" ||
      !Array.isArray(value.view.recipients)
    )
      throw Error(
        "This runner serves an incompatible setup model. Retain its original state.",
      );
    const snapshot = value as unknown as Web2Snapshot;
    const sessionRemainingSeconds = parseSessionRemainingSeconds(
      response.headers.get(SESSION_REMAINING_HEADER),
    );
    if (sessionRemainingSeconds !== undefined) {
      snapshot.sessionRemainingSeconds = sessionRemainingSeconds;
    }
    const serverTimeRaw = response.headers.get("X-Pirate-Server-Time-Seconds")?.trim();
    if (serverTimeRaw && /^\d+$/.test(serverTimeRaw)) {
      const parsed = Number(serverTimeRaw);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        snapshot.serverTimeSeconds = parsed;
      }
    }
    const { communityAddress, selection } = snapshot.view;
    // Never treat a named reservation as an application URL. A missing
    // selection can still be resumed, but an issued origin must be HTTPS.
    if (communityAddress && selection) httpsOrigin(selection.origin);
    const expected = action === "prepare" ? input.communityAddress : current?.view.communityAddress;
    if (
      record(expected) &&
      (!communityAddress || communityAddress.kind !== expected.kind || communityAddress.name !== expected.name)
    )
      throw Error("The server did not retain the selected community address.");
    return snapshot;
  }
  return {
    state: () => request(),
    send: (
      action: Web2Action,
      input: Record<string, unknown>,
      current: Web2Snapshot,
    ) => request(action, input, current),
  };
}
