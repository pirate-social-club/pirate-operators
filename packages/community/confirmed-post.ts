/** True for a job whose post the chain has confirmed. The operation is confirmed
 * only on a successful receipt, and no code here takes that back. `job` is the name of
 * the publication_jobs table in the statement around it. */
export const confirmedPost = (job: string) => `EXISTS(SELECT 1 FROM external_operations o
  WHERE o.job_id=${job}.job_id AND o.step='publication' AND o.status='confirmed')`;

/** True for a posted song whose catalogue entry is all that is still open. It was
 * recognized and its exact signed post was bound to the catalogue before it was
 * sent; `obligation` names that song's catalogue row. A job that was ended is not
 * one of these. */
export const awaitingCatalog = (job: string, obligation: string) => `(${job}.phase IN ('catalog_confirm','uncertain')
  AND (${job}.phase='catalog_confirm' OR json_extract(${job}.progress_json,'$.resumePhase')='catalog_confirm')
  AND EXISTS(SELECT 1 FROM external_operations posted WHERE posted.job_id=${job}.job_id AND posted.step='publication' AND posted.status='confirmed'
    AND posted.operation_id=json_extract(${obligation}.posting_json,'$.operationId')
    AND posted.provider_id=json_extract(${obligation}.posting_json,'$.transactionHash')))`;
