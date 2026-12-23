import { VIDEO_CONSENT } from "./contracts.ts";

export const PUBLIC_CLIP = `purpose='public-feed' AND json_extract(body,'$.publicationConsent') IS '${VIDEO_CONSENT}'`;

/** Public clips taken down by a person whose files, pins or post are not all
 * gone yet. The scheduler finishes these and the host inspection counts them,
 * so both must select the same rows. */
export const UNFINISHED_PUBLIC_REMOVAL = `${PUBLIC_CLIP} AND state IN ('withdrawn','revoked')
  AND json_extract(body,'$.erasePending')=1`;

const seen = "body,'$.videoPost.hideOutdated'";
const signed =
  "json_extract(body,'$.videoPost.hide.request_json'),'$.publication.configurationRevision'";

/** Of those, the ones whose hide can never be sent: a later configuration
 * revision than the signed one has been seen, and revisions only go up. A bare
 * flag of an earlier release proves less and does not count. Both must be
 * integers, because SQLite reads `true` as 1 and sorts text above any number.
 * Never null, so a row is always in one of the two counts. */
export const OUTDATED_HIDE = `coalesce(json_type(${seen})='integer' AND json_type(${signed})='integer'
  AND json_extract(${seen}) > json_extract(${signed}), 0)`;
