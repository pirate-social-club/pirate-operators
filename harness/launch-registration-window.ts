// The time in which the registration service holds its key. Whatever happens
// after opening, this closes it: after a registration, on every way out, and at
// the latest at the deadline.
import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { hashJson, insist, object } from "../packages/community/common.ts";
import { read, remember, timed, check, type Ports } from "./launch-break-inputs.ts";

/** The program starts to close here. Closing took up to 3 minutes in the
 * recorded install, and the service must be closed after 15. */
export const CLOSE_AFTER_MS = 11 * 60_000;
/** The guard closes here if the program is still running but did not. */
export const GUARD_AFTER_MS = 13 * 60_000;

/** The network or another command was in the way. Asking again is safe. */
export const unanswered = ["origin_unconfirmed_preserve_journal", "disarm_outcome_unknown", "enrollment_readback_failed",
  "worker_transition_pending", "enrollment_service_lock_unavailable", "opening_not_confirmed"] as const;
/** No opening confirmed. Neither error rules out a request already in progress. */
export const unopened = ["missing_arm_intent", "arm_outcome_unknown_do_not_retry"] as const;
const among = (codes: readonly string[], error: unknown) => typeof error === "string" && codes.includes(error);

type Row = Record<string, unknown>;
type Io = Pick<Ports, "command" | "wait" | "notice">;

/** One command at a time. A lost network is waited for: up to 10 minutes, and up
 * to 2 hours for a removal, because giving up would leave the key. `first` takes
 * the place of the first try. */
export function originCommands(io: Io) {
  let turn: Promise<unknown> = Promise.resolve();
  return async (args: string[], first?: () => Promise<Row>): Promise<Row> => {
    for (let n = 0; ; n++) {
      const next = turn.then(() => n === 0 && first ? first() : io.command("enrollment-origin-cli", args));
      turn = next.catch(() => {});
      const row = await next;
      const removal = args[0] === "disarm";
      if (!among(unanswered, row.error) || n >= (removal ? 1440 : 120)) return row;
      if (n % 12 === 0) io.notice("No answer from the registration service to " + args[0] + ". Trying again." +
        (removal ? " IT IS STILL OPEN as far as this program knows. Check the network." : ""));
      await io.wait(5_000);
    }
  };
}

// A primary request admitted before removal may still claim both IDs before
// the deadline. Neither a snapshot nor a local timer proves the work ended.
// Use the policy already bound by the review, including for older journals.
// Before a review exists this check can only stop an automatic restart.
export async function requireOrdinaryRetry(request: string, review?: string) {
  const { selection, journal } = await read(request);
  const policy = object(object(selection).hostPolicy);
  if (review !== undefined) {
    check(typeof journal === "string");
    const preview = await read(join(journal, "preview.json"));
    check(hashJson(preview) === review && object(preview.binding).hostPolicyHash === hashJson(policy));
  }
  const kind = object(object(object(policy.body).ingress).tls).kind;
  insist(kind === "public-acme" || kind === "local-fixture-ca", "registration_work_unresolved");
}

export type RegistrationWindow = Awaited<ReturnType<typeof registrationWindow>>;
export async function registrationWindow({ io, dir, request, review, help, closeAtMs = Infinity }:
  { io: Io; dir: string; request: string; review: string; help: string; closeAtMs?: number }) {
  await mkdir(dir, { mode: 0o700, recursive: true });
  const send = originCommands(io), origin = (action: string, first?: () => Promise<Row>) => send([action, request, review], first);
  const file = join(dir, "closed.json");
  const closed = async () => await lstat(file).catch(e => { if (e.code !== "ENOENT") throw e; }) !== undefined;
  let closing: Promise<void> | undefined, failed = false;
  const close = () => closing ??= (async () => {
    if (await closed()) return;
    io.notice("Closing the registration service.");
    const row = await timed(dir, "closing", async () => {
      const first = await origin("disarm");
      if (!among(unopened, first.error)) return first;
      // An opening that was sent just before may still take effect.
      await io.wait(15_000);
      return origin("disarm");
    });
    const never = among(unopened, row.error);
    check(never || row.review === review && (row.phase === "contained" || row.phase === "closed"));
    await remember(dir, "closed", { review, opened: !never });
    io.notice("The registration service is closed.");
  })().catch(error => {
    failed = true;
    io.notice("THE REGISTRATION SERVICE COULD NOT BE CLOSED and may still be open. Nothing was handed to the server. See " + help);
    throw error;
  });
  const tick = () => { if (Date.now() >= closeAtMs) close().catch(() => {}); };
  // Also while another command hangs.
  const timer = setInterval(tick, 5_000);
  timer.unref();
  return {
    origin, close, closed, tick,
    get failed() { return failed; },
    /** Settles when a closing that has started is finished. */
    async settled() { if (closing) await closing; },
    due: () => Date.now() >= closeAtMs,
    stop: () => clearInterval(timer),
    /** Follow a recorded original. Only an ordinary attempt may return false. */
    async followOriginal() {
      const receipt = await read(file);
      check(receipt.review === review && typeof receipt.opened === "boolean");
      if (receipt.opened) {
        const row = await origin("observe");
        check(row.review === review && typeof row.phase === "string");
        if (["signed", "dispatched", "confirming", "safe", "closed"].includes(row.phase)) return true;
        insist(row.phase !== "claim-unresolved", "registration_claim_unresolved");
        check(["unprepared", "prepared", "planned"].includes(row.phase));
      }
      await requireOrdinaryRetry(request, review);
      return false;
    },
  };
}
