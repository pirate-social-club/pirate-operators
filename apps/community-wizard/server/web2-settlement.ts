import type { HostedEnrollmentStatus } from "../../../packages/community-setup/linux-web2-profile.ts";

const READ_MS = 30_000;
const SLOWEST_READ_MS = 600_000;

/** Repeat a background read while this server runs, during setup and later in
 * the permanent service, which starts the same server. A failure waits longer
 * before the next attempt. The read asks for the next one itself. */
export function createBackgroundRead(run: () => Promise<void>, everyMs = READ_MS) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  function schedule(delay = everyMs) {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      timer = undefined;
      try {
        await run();
      } catch {
        // A later attempt can succeed. A newer status may have rescheduled.
        if (!timer) schedule(Math.min(delay * 2, SLOWEST_READ_MS));
      }
    }, delay);
    timer.unref();
  }
  return {
    schedule,
    /** Wait twice as long after each attempt that changed nothing. */
    backOff: (attempts: number) => schedule(Math.min(everyMs * 2 ** attempts, SLOWEST_READ_MS)),
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

/** Finish the gas settlement of a registration that setup has moved past.
 *
 * The registrar reports a registration once it is included, and settles its
 * reservation in the first status read after the block is safe. A funded
 * setup waits on a page that repeats that read. An unfunded setup continues,
 * so the read repeats here. It is only a status read: it cannot redeem or
 * fund, and its failures are never saved or shown. `moved` gets each reply.
 * It may save only a new block for the same registration. */
export function createRegistrationSettlement(
  read: () => Promise<HostedEnrollmentStatus>,
  everyMs?: number,
  moved: (status: HostedEnrollmentStatus) => Promise<void> = async () => {},
) {
  const { schedule, stop } = createBackgroundRead(async () => moved(observe(await read())), everyMs);
  /** Take the pending flag off a status before setup saves it. The host
   * compares installation drafts, which must not change on settlement. */
  function observe(status: HostedEnrollmentStatus): HostedEnrollmentStatus {
    let pending = false;
    const operations = status.operations.map((op) => {
      // A replaced block can leave the sent registration without a receipt.
      if (op.kind === "registration" && op.state === "dispatched") pending = true;
      if (op.kind !== "registration" || op.receipt === null || typeof op.receipt !== "object" ||
        !("settlementPending" in op.receipt)) return op;
      const { settlementPending, ...receipt } = op.receipt;
      pending ||= settlementPending === true;
      return { ...op, receipt };
    });
    if (pending) schedule();
    return { ...status, operations };
  }
  return {
    observe,
    /** The saved status does not say whether it settled. Read it again. */
    resume: () => schedule(),
    stop,
  };
}
