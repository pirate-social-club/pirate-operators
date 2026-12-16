// The second pairing, after the service restart before the publishing approval.
//
// It uses the same tab of the same window and the service's own pairing form.
// The transport guard is put back before the services stop and stays until the
// new pairing succeeds. An early click, or a page that opens at an unexpected
// stage, cannot send anything.
import { setTimeout as delay } from "node:timers/promises";
import {
  bindOperatorBrowser,
  OperatorRefusal,
  type OperatorContext,
  type OperatorSession,
} from "./wizard-operator-pair-browser.ts";

export interface SecondPairing {
  /** Block the setup tab while the owner waits for the restart. */
  lock(): Promise<void>;
  /** Returns null when the page is back at Turn on publishing, otherwise the reason. */
  pair(code: string, check: () => Promise<string | null>): Promise<string | null>;
}

// The reloaded page checks the signing origin by itself, also at this stage.
const SIGNING_CHECK = "/api/web2/signing-preflight";

export function secondPairing(options: {
  origin: string;
  context: OperatorContext;
  stepTimeoutMs?: number;
  pollIntervalMs?: number;
}): SecondPairing {
  const { origin, context, stepTimeoutMs = 60_000, pollIntervalMs = 250 } = options;
  // Each guard stays until the next one is in place or a pairing succeeds.
  let held: OperatorSession | undefined;

  return {
    async lock() {
      held ??= await bindOperatorBrowser(origin, context);
    },

    async pair(code, check) {
      try {
        if (context.pages().length !== 1) return "unexpected_window";
        const session = await bindOperatorBrowser(origin, context);
        await held?.unbind();
        held = session;

        await session.open();
        // No form means there is no unused code, or the service was not restarted.
        if (!(await session.pairingForm())) return "pairing_form_unavailable";
        await session.fillPairingCode(code);
        session.arm("/pair");
        session.arm(SIGNING_CHECK);
        await session.click("Connect");

        for (const deadline = Date.now() + stepTimeoutMs; ; await delay(pollIntervalMs)) {
          session.check();
          // A document can be replaced between two reads.
          const heading = await session.heading().catch(() => null);
          if (heading === "Pairing code required") return "pairing_refused";
          if (heading === "Turn on publishing") break;
          if (Date.now() >= deadline) return "wrong_setup_page";
        }
        const reason = await check();
        if (reason) return reason;
        await session.release(["/pair"], SIGNING_CHECK);
        held = undefined;
        return null;
      } catch (error) {
        return error instanceof OperatorRefusal ? error.reason : "connection_lost";
      }
    },
  };
}
