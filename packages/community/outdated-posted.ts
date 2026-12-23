/** The author's answer for a song that was posted under an earlier configuration
 * and does not show yet, because its catalogue entry is still open. */
export const OUTDATED_POSTED = "publication_outdated_posted";
const MARK = "outdated-posted:";
/** Durable, and written only for a publication with a confirmed receipt. */
export const outdatedPosted = (operationId: string) => MARK + operationId;
/** True for a publication_jobs row with that mark. No worker can finish it under
 * the present configuration, so none is woken for it. */
export const POSTED_JOB = `EXISTS(SELECT 1 FROM external_operations e
  JOIN transaction_guards g ON g.guard_id='${MARK}'||e.operation_id
  WHERE e.job_id=publication_jobs.job_id AND e.step='publication')`;
export async function isOutdatedPosted(db: D1Database, jobId: string) {
  return !!(await db
    .withSession("first-primary")
    .prepare(`SELECT 1 AS found FROM publication_jobs WHERE job_id=? AND phase<>'published' AND ${POSTED_JOB}`)
    .bind(jobId)
    .first());
}
