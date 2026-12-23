/** True for a job whose post the chain has confirmed. The operation is confirmed
 * only on a successful receipt, and no code here takes that back. `job` is the name of
 * the publication_jobs table in the statement around it. */
export const confirmedPost = (job: string) => `EXISTS(SELECT 1 FROM external_operations o
  WHERE o.job_id=${job}.job_id AND o.step='publication' AND o.status='confirmed')`;
