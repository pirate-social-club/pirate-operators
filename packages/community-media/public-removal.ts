import { VIDEO_CONSENT } from "./contracts.ts";

export const PUBLIC_CLIP = `purpose='public-feed' AND json_extract(body,'$.publicationConsent') IS '${VIDEO_CONSENT}'`;

/** Public clips taken down by a person whose files, pins or post are not all
 * gone yet. The scheduler finishes these and the host inspection counts them,
 * so both must select the same rows. */
export const UNFINISHED_PUBLIC_REMOVAL = `${PUBLIC_CLIP} AND state IN ('withdrawn','revoked')
  AND json_extract(body,'$.erasePending')=1`;

/** Of those, the ones whose hide can never be sent: a later configuration
 * revision than the signed one has been seen, and revisions only go up. A bare
 * flag of an earlier release proves less and does not count. */
export const OUTDATED_HIDE = `coalesce(json_extract(body,'$.videoPost.hideOutdated')
  > json_extract(json_extract(body,'$.videoPost.hide.request_json'),'$.publication.configurationRevision'), 0)`;
