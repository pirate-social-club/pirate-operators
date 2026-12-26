import assert from "node:assert/strict";
import test from "node:test";
import {
  installAbortSignalAny,
  installAbortSignalTimeout,
} from "../../web/src/abort-signal-any.ts";
import { Web2TransportError } from "../src/setup/setup-failure.ts";
import { createWeb2WizardClient } from "../src/web2-api.ts";

const VALID_CSRF = "a".repeat(64);

function okSnapshotResponse() {
  return new Response(
    JSON.stringify({
      available: true,
      csrf: VALID_CSRF,
      view: {
        schema: "pirate.web2-wizard-view/1",
        revision: 1,
        phase: "idle",
        busy: false,
        recipients: [],
      },
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    },
  );
}

test("Wizard client works when AbortSignal.any and AbortSignal.timeout are missing and leaves no open timer", async () => {
  const anyDescriptor = Object.getOwnPropertyDescriptor(AbortSignal, "any");
  const timeoutDescriptor = Object.getOwnPropertyDescriptor(AbortSignal, "timeout");
  delete (AbortSignal as { any?: unknown }).any;
  delete (AbortSignal as { timeout?: unknown }).timeout;
  try {
    installAbortSignalAny();
    installAbortSignalTimeout();
    assert.equal(typeof AbortSignal.any, "function");
    assert.equal(typeof AbortSignal.timeout, "function");

    let seenSignal: AbortSignal | null | undefined;
    const timeoutsBefore = process
      .getActiveResourcesInfo()
      .filter((name) => name === "Timeout").length;
    const client = createWeb2WizardClient(async (_input, init) => {
      seenSignal = init?.signal;
      return okSnapshotResponse();
    });
    const snapshot = await client.state();
    assert.equal(snapshot.available, true);
    assert.ok(seenSignal instanceof AbortSignal);
    assert.equal(seenSignal.aborted, false);
    assert.equal(
      process.getActiveResourcesInfo().filter((name) => name === "Timeout").length,
      timeoutsBefore,
    );

    const standInTimeout = AbortSignal.timeout;
    AbortSignal.timeout = () => standInTimeout(15);
    let abortedReason: unknown;
    const stalledClient = createWeb2WizardClient(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error("missing_signal"));
            return;
          }
          const failSafe = setTimeout(
            () => reject(new Error("timeout_standin_did_not_fire")),
            5_000,
          );
          const onAbort = () => {
            clearTimeout(failSafe);
            abortedReason = signal.reason;
            reject(signal.reason);
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }),
    );
    await assert.rejects(stalledClient.state(), Web2TransportError);
    assert.ok(abortedReason instanceof DOMException);
    assert.equal(abortedReason.name, "TimeoutError");
  } finally {
    if (anyDescriptor) Object.defineProperty(AbortSignal, "any", anyDescriptor);
    else delete (AbortSignal as { any?: unknown }).any;
    if (timeoutDescriptor)
      Object.defineProperty(AbortSignal, "timeout", timeoutDescriptor);
    else delete (AbortSignal as { timeout?: unknown }).timeout;
  }
});
