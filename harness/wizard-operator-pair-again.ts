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
  /**
   * Returns null when the page is back at Turn on publishing, otherwise the
   * reason. After PAIRING_UNCONFIRMED the tab stays locked for good.
   */
  pair(code: string, check: () => Promise<string | null>): Promise<string | null>;
}

/** The code may have been sent and used, and nothing shows whether it was. No further code may be asked for. */
export const PAIRING_UNCONFIRMED = "pairing_unconfirmed";

// The reloaded page checks the signing origin by itself, also at this stage.
const SIGNING_CHECK = "/api/web2/signing-preflight";
/** The service's own reply to a code it did not accept. */
const REFUSED = ["Pairing code required", "That code didn’t work", "Too many tries", "Code expired"];
const PAIRED = "Turn on publishing";
/** The reasons a state check gives when it could not read the setup state. */
const UNREAD = ["connection_lost", "session_ended", "unexpected_window"];

/** The longest wait for an error page. Some failed loads, such as a timeout, never show one. */
const ERROR_PAGE_LIMIT_MS = 5_000;

interface TabFrame {
  url(): string;
  parentFrame(): unknown;
}
/** The part of Playwright's Page that reports a replaced document. */
interface LoadingTab {
  on(event: "framenavigated", handler: (frame: TabFrame) => void): unknown;
  off(event: "framenavigated", handler: (frame: TabFrame) => void): unknown;
}

/**
 * Loads the Wizard once. Chromium can report a failed load before its own error
 * page is in place, and that late page would then interrupt the load for the next
 * answer. So a failure is passed on only once the error page has arrived. This
 * listens and never loads or sends anything again.
 */
async function openOnce(session: OperatorSession, tab: LoadingTab, limitMs: number): Promise<void> {
  let arrived!: () => void;
  const errorPage = new Promise<void>((done) => { arrived = done; });
  const watch = (frame: TabFrame) => {
    if (frame.parentFrame() === null && frame.url().startsWith("chrome-error:")) arrived();
  };
  // Listening starts first, because the tab may still show an earlier error page.
  tab.on("framenavigated", watch);
  try {
    await session.open();
  } catch (error) {
    const limit = new AbortController();
    await Promise.race([errorPage, delay(limitMs, undefined, { signal: limit.signal }).catch(() => {})]);
    limit.abort();
    throw error;
  } finally {
    tab.off("framenavigated", watch);
  }
}

export function secondPairing(options: {
  origin: string;
  context: OperatorContext;
  stepTimeoutMs?: number;
  pollIntervalMs?: number;
}): SecondPairing {
  const { origin, context, stepTimeoutMs = 60_000, pollIntervalMs = 250 } = options;
  // Each guard stays until the next one is in place or a pairing succeeds.
  let held: OperatorSession | undefined;
  let stopped = false;
  const unconfirmed = () => {
    stopped = true;
    // A timeout can precede the form POST. Cancel both unused permissions now.
    held?.stopWrites();
    return PAIRING_UNCONFIRMED;
  };

  return {
    async lock() {
      held ??= await bindOperatorBrowser(origin, context);
    },

    async pair(code, check) {
      if (stopped) return PAIRING_UNCONFIRMED;
      // From the click on, the code may have left, whatever the click reports.
      let submitted: OperatorSession | undefined;
      try {
        const tabs = context.pages();
        if (tabs.length !== 1) return "unexpected_window";
        const session = await bindOperatorBrowser(origin, context);
        await held?.unbind();
        held = session;

        await openOnce(session, tabs[0] as unknown as LoadingTab, Math.min(stepTimeoutMs, ERROR_PAGE_LIMIT_MS));
        // No form means there is no unused code, or the service was not restarted.
        if (!(await session.pairingForm())) return "pairing_form_unavailable";
        await session.fillPairingCode(code);
        session.arm("/pair");
        session.arm(SIGNING_CHECK);
        // A refusal recorded by now still comes before the click.
        session.check();
        submitted = session;
        await session.click("Connect");

        for (const deadline = Date.now() + stepTimeoutMs; ; await delay(pollIntervalMs)) {
          session.check();
          // A document can be replaced between two reads.
          const heading = await session.heading().catch(() => null);
          if (heading !== null && REFUSED.includes(heading)) return "pairing_refused";
          if (heading === PAIRED) break;
          if (Date.now() < deadline) continue;
          // The form has no heading, and the browser's own error page can have one. So only
          // a state that the new session could read proves that the code was accepted.
          const state = heading === null ? "connection_lost" : await check();
          return state !== null && UNREAD.includes(state) ? unconfirmed() : "wrong_setup_page";
        }
        const reason = await check();
        if (reason === "connection_lost") return unconfirmed();
        if (reason) return reason;
        await session.release(["/pair"], SIGNING_CHECK);
        held = undefined;
        return null;
      } catch (error) {
        const refusal = error instanceof OperatorRefusal ? error.reason : null;
        if (!submitted) return refusal ?? "connection_lost";
        if (refusal === null) return unconfirmed();
        // A recorded refusal keeps its own reason only if the page shows what became of the code.
        const heading = await submitted.heading().catch(() => null);
        return heading !== null && (REFUSED.includes(heading) || heading === PAIRED) ? refusal : unconfirmed();
      }
    },
  };
}
