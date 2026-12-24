import { CommunityError, insist, object } from "../packages/community/common.ts";
import type { OperationResult, PublicationDriver, Reconciliation } from "../packages/community/publication.ts";
import { requireAuthorizedOwner } from "../packages/community/owner-authorization.ts";
import {
  isPublicationStep,
  jobSteps,
  loadJob,
  type PublicationJob,
} from "../packages/community/publication-store.ts";
import {
  CONFIGURATION_OUTDATED,
  NOT_WAITING,
  PERMISSION_ENDED,
  PERMISSION_RENEWED,
  PERMISSION_UPLOAD_OPEN,
  permissionWaits,
  permissionWindowRefusals,
  publicationPermission,
} from "../packages/community/publication-permission.ts";
import type { FirstSongDriverPorts } from "./first-song-driver.ts";

/** How long a waiting song leaves the minute sweep to others. */
const PERMISSION_WAIT_MS = 15 * 60_000;
/** The refusing service's clock may be this far ahead of the community's. */
const CLOCK_MARGIN_SECONDS = 30;
const gatedSteps: ReadonlySet<string> = new Set([
  "catalog_reserve", "pin_audio", "pin_lyrics", "pin_manifest", "publication",
]);
// Signed bytes, or an upload whose outcome or budget is still open. Such a song
// is never ended here: its money is settled first.
const UNSETTLED = `EXISTS(SELECT 1 FROM external_operations o WHERE o.job_id=publication_jobs.job_id AND (
  (o.step='publication' AND (o.status<>'planned' OR o.prepared_json IS NOT NULL)) OR
  (o.step IN ('pin_audio','pin_lyrics','pin_manifest') AND o.status NOT IN ('planned','confirmed'))))`;
// Files stored before the catalog was ready do not hold their song back. If it
// ends, they are removed again (early-pin-removal.ts).
const SIGNED = `EXISTS(SELECT 1 FROM external_operations o WHERE o.job_id=publication_jobs.job_id AND
  o.step='publication' AND (o.status<>'planned' OR o.prepared_json IS NOT NULL))`;
// Under other terms any request that was begun has to be settled first.
const BEGUN = `EXISTS(SELECT 1 FROM external_operations o WHERE o.job_id=publication_jobs.job_id AND (
  o.status NOT IN ('planned','confirmed') OR (o.step='publication' AND (o.status<>'planned' OR o.prepared_json IS NOT NULL))))`;

const permissionOf = (ports: FirstSongDriverPorts, job: PublicationJob, aheadSeconds = 0) =>
  publicationPermission(
    object(JSON.parse(job.authority_json)),
    ports,
    ports.ownerAuthorization,
    (ports.ownerVerification?.now() ?? Math.floor((ports.clock?.now() ?? Date.now()) / 1000)) + aheadSeconds,
  );

/** Whether an owner's song was accepted under an earlier configuration of this
 * same community. Every step refuses such a song for good, whatever its window. */
function earlierRevision(ports: FirstSongDriverPorts, job: PublicationJob) {
  const authority = object(JSON.parse(job.authority_json)), present = ports.managed.configuration;
  return authority.creator === null && authority.communityId === present.communityId &&
    typeof authority.configurationRevision === "number" &&
    authority.configurationRevision < present.configurationRevision;
}

/** Asked before a song is resumed or leased. Returns the phase it stays in or
 * ends in, or null when its ordinary run goes on. Asks no service. */
export async function permissionGate(
  ports: FirstSongDriverPorts,
  job: PublicationJob & { error_code?: string | null; due_at?: number },
  now: number,
): Promise<{ phase: string; code: string | null } | null> {
  const step = job.phase === "uncertain"
    ? object(JSON.parse(job.progress_json)).resumePhase
    : job.phase;
  if (typeof step !== "string" || !gatedSteps.has(step)) return null;
  const waiting = permissionWaits.has(job.error_code ?? "");
  const judged = permissionOf(ports, job);
  const outdated = judged === "changed" && earlierRevision(ports, job);
  const permission = outdated ? "revised" : judged;
  const goOn = async () => {
    if (waiting)
      await ports.db
        .prepare("UPDATE publication_jobs SET error_code=NULL,due_at=?,updated_at=? WHERE job_id=? AND revision=? AND error_code=? AND due_at=?")
        .bind(now, now, job.job_id, job.revision, job.error_code, job.due_at ?? null)
        .run();
    return null;
  };
  if (permission === "current" || permission === "changed") return goOn();
  const { results: operations } = await ports.db
    .withSession("first-primary")
    .prepare("SELECT step,status,prepared_json FROM external_operations WHERE job_id=?")
    .bind(job.job_id)
    .all<{ step: string; status: string; prepared_json: string | null }>();
  const publication = operations.find((row) => row.step === "publication");
  // Signed, so the nonce and the chain decide.
  if (publication && (publication.status !== "planned" || publication.prepared_json !== null)) return goOn();
  const own = operations.find((row) => row.step === step);
  // What is already on its way is still looked up under its own window, and an
  // outcome already saved is still taken. The recognition service decides on its
  // own, so its answer is asked for on every look, also while the song waits.
  if (permission === "ended" && ["running", "uncertain", "failed"].includes(own?.status ?? "")) {
    if (step === "catalog_reserve") return goOn();
    if (!waiting && step.startsWith("pin_")) return null;
  }
  // An upload prepared or sent before the renewal has money of its own to settle.
  // Under an earlier configuration no step can settle anything: each refuses the
  // song before it asks. So whatever is open is ended with it, and the sweep then
  // cancels its catalog request and removes its early files.
  const unsettled = !outdated && operations.some((row) =>
    (permission === "revised" || (row.step.startsWith("pin_") && step !== "catalog_reserve")) &&
    row.status !== "planned" && row.status !== "confirmed");
  if (permission !== "ended" && !unsettled) {
    const code = permission === "revised" ? CONFIGURATION_OUTDATED : PERMISSION_RENEWED;
    // Ending a song is final, so the renewal must be the owner's own.
    await requireAuthorizedOwner(ports.ownerAuthorization, ports.managed.configuration,
      ports.release.ownerGrant!.ownerWallet, Math.floor(now / 1000), ports.ownerVerification);
    const [ended] = await ports.db.batch([
      ports.db
        .prepare(
          `UPDATE publication_jobs SET phase='failed',error_code=?,lease_token=NULL,lease_until=0,updated_at=?,revision=revision+1
           WHERE job_id=? AND revision=? AND phase=? AND lease_until<=? AND NOT ${outdated ? SIGNED : permission === "revised" ? BEGUN : step === "catalog_reserve" ? SIGNED : UNSETTLED}`,
        )
        .bind(code, now, job.job_id, job.revision, job.phase, now),
      // What was never begun is closed. Anything begun keeps its own record.
      ports.db
        .prepare(
          `UPDATE external_operations SET status='failed',error_code=?,completed_at=?
           WHERE job_id=? AND status='planned'
             AND EXISTS(SELECT 1 FROM publication_jobs WHERE job_id=? AND phase='failed' AND error_code=?)`,
        )
        .bind(code, now, job.job_id, job.job_id, code),
    ]);
    // Otherwise another worker holds it; the next look decides.
    return ended!.meta.changes === 1
      ? { phase: "failed", code }
      : { phase: job.phase, code: job.error_code ?? null };
  }
  const code = permission === "ended" ? PERMISSION_ENDED : PERMISSION_UPLOAD_OPEN;
  // Each look moves the song behind the others that wait.
  await ports.db
    .prepare(
      `UPDATE publication_jobs SET error_code=?,due_at=?,updated_at=?
       WHERE job_id=? AND revision=? AND phase=? AND lease_until<=?`,
    )
    .bind(code, now + PERMISSION_WAIT_MS, now, job.job_id, job.revision, job.phase, now)
    .run();
  return { phase: job.phase, code };
}

/** The author's own resume. A song that waits for the permission is refused with
 * the code its author already sees, also when the wait is set meanwhile. */
export async function resumeUnlessWaiting(db: D1Database, id: string, accountId: string, time = Date.now()) {
  const read = async () => {
    const job = await loadJob(db, id) as PublicationJob & { error_code: string | null };
    if (permissionWaits.has(job.error_code ?? "")) throw new CommunityError(job.error_code!, 409);
    return job;
  };
  const job = await read(), { resumePhase } = object(JSON.parse(job.progress_json));
  insist(
    job.phase === "uncertain" && typeof resumePhase === "string" &&
      isPublicationStep(resumePhase) && jobSteps(job).includes(resumePhase),
    "job_not_reconcilable",
    409,
  );
  const changed = await db
    .prepare(
      `UPDATE publication_jobs SET phase=?,due_at=?,error_code=NULL,updated_at=?
       WHERE job_id=? AND phase='uncertain' AND revision=? AND ${NOT_WAITING} AND EXISTS(
         SELECT 1 FROM media_submissions WHERE submission_id=publication_jobs.submission_id AND account_id=?)`,
    )
    .bind(resumePhase, time, time, id, job.revision, accountId)
    .run();
  if (changed.meta.changes === 1) return;
  await read();
  insist(false, "job_not_reconcilable", 409);
}

/** Notices a permission that ends inside one step, before a refusal is saved
 * as that step's outcome. */
export function watchPermission(ports: FirstSongDriverPorts, driver: PublicationDriver) {
  const ended = new Set<string>();
  // Only steps the gate lets wait. Admission and a posted song keep their own answers.
  const stopped = (step: string, job: PublicationJob | undefined, code: string) =>
    !!job && gatedSteps.has(step) && gatedSteps.has(job.phase) && permissionWindowRefusals.has(code) &&
    permissionOf(ports, job, CLOCK_MARGIN_SECONDS) === "ended";
  const refused = (step: string, job: PublicationJob | undefined, result: Reconciliation | OperationResult) =>
    result.kind === "held" && stopped(step, job, result.code);
  // The readiness check comes before the owner's and names no reason. Once the
  // permission has ended nothing may be sent, whatever that reason is.
  const unready = (step: string, job: PublicationJob | undefined, code: string) =>
    code === "release_service_unavailable" && !!job && gatedSteps.has(step) && gatedSteps.has(job.phase) &&
    permissionOf(ports, job) === "ended";
  const throwing = async <T>(step: string, job: PublicationJob | undefined, work: () => Promise<T>, sends = true) => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof CommunityError &&
        (stopped(step, job, error.code) || (sends && unready(step, job, error.code)))) ended.add(step);
      throw error;
    }
  };
  const watched: PublicationDriver = {
    ...driver,
    prepare: (operation, job) => throwing(operation.step, job, () => driver.prepare(operation, job)),
    execute(operation, job) {
      // A signed post keeps its own outcome.
      if (operation.step === "publication") return driver.execute(operation, job);
      return throwing(operation.step, job, async () => {
        const result = await driver.execute(operation, job);
        // Uncertain, not failed: the upload keeps its record and its budget.
        if (refused(operation.step, job, result)) throw new CommunityError((result as { code: string }).code, 403);
        return result;
      });
    },
    async reconcile(operation, job) {
      if (operation.step === "publication") return driver.reconcile(operation, job);
      // A thrown refusal stays an error, so the step keeps its diagnosis.
      const result = await throwing(operation.step, job, () => driver.reconcile(operation, job), false);
      if (!refused(operation.step, job, result)) {
        // Still undecided: it waits again and is asked for at the next look.
        if (operation.step === "catalog_reserve" && result.kind === "unknown" && job &&
          gatedSteps.has(job.phase) && permissionOf(ports, job) === "ended") {
          ended.add(operation.step);
          return { kind: "unknown" };
        }
        return result;
      }
      ended.add(operation.step);
      return { kind: "unknown" };
    },
  };
  return { driver: watched, endedIn: (step: string) => ended.has(step) };
}

/** Lets a song wait whose own step met the end. Only the worker that held this
 * lease, or wrote this revision, may do it. */
export async function waitForPermission(ports: FirstSongDriverPorts, leased: PublicationJob, now: number) {
  insist(gatedSteps.has(leased.phase), "invalid_job_phase", 503);
  const saved = await ports.db
    .prepare(
      `UPDATE publication_jobs SET phase=?,error_code=?,due_at=?,lease_token=NULL,lease_until=0,updated_at=?
       WHERE job_id=? AND ((phase=? AND lease_token=? AND revision=?) OR (phase='uncertain' AND lease_token IS NULL AND revision=?))`,
    )
    .bind(leased.phase, PERMISSION_ENDED, now + PERMISSION_WAIT_MS, now, leased.job_id,
      leased.phase, leased.lease_token, leased.revision, leased.revision + 1)
    .run();
  return saved.meta.changes === 1;
}
