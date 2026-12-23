import { VIDEO_CONSENT } from "./contracts.ts";

export const PUBLIC_CLIP = `purpose='public-feed' AND json_extract(body,'$.publicationConsent') IS '${VIDEO_CONSENT}'`;

/** Public clips taken down by a person whose files, pins or post are not all
 * gone yet. The scheduler finishes these and the host inspection counts them,
 * so both must select the same rows. */
export const UNFINISHED_PUBLIC_REMOVAL = `${PUBLIC_CLIP} AND state IN ('withdrawn','revoked')
  AND json_extract(body,'$.erasePending')=1`;
