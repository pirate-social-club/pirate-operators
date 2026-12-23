import { canonical, object } from "./common.ts";
import {
  publicationExecutionProfile,
  type PublicationExecutionProfile,
} from "./publication-profile.ts";
import { ownerAuthorizationRecord } from "./owner-authorization-typed-data.ts";
import { isPriorBudgetPeriod, validateOwnerGrant } from "../release/owner-grant.ts";

/** The author's answer while the owner's permission to post has ended. */
export const PERMISSION_ENDED = "publication_permission_ended";
/** The author's answer once a renewal has ended an unsigned song. */
export const PERMISSION_RENEWED = "publication_permission_renewed";
/** The author's answer when the community's settings changed before anything of
 * the song was published. */
export const CONFIGURATION_OUTDATED = "publication_configuration_outdated";
/** Posting is allowed again, but an upload of this song is not settled yet. */
export const PERMISSION_UPLOAD_OPEN = "publication_upload_unclear";
/** A song that waits under one of these keeps its step. */
export const permissionWaits: ReadonlySet<string> = new Set([PERMISSION_ENDED, PERMISSION_UPLOAD_OPEN]);
/** Belongs inside every write that clears a code or a due time to resume a song:
 * another worker may set the wait after the last read. */
export const NOT_WAITING = `COALESCE(error_code,'') NOT IN ('${PERMISSION_ENDED}','${PERMISSION_UPLOAD_OPEN}')`;
/** Refusals that name the owner's window. The clock decides what they mean. */
export const permissionWindowRefusals: ReadonlySet<string> = new Set([
  "owner_authorization_outside_window",
  "owner_grant_outside_window",
  "owner_budget_window_not_current",
]);

type ExecutionPorts = Parameters<typeof publicationExecutionProfile>[0];
type OwnerProfile = Extract<
  PublicationExecutionProfile,
  { schema: "pirate.publication-execution-profile/2" }
>;
export type PublicationPermission =
  /** Nothing to do here: the ordinary checks decide. */
  | "current"
  | "ended"
  /** The same job in everything but a later window that is valid now. */
  | "renewed"
  /** A later window that is valid now, for the same owner, with other limits or
   * another configuration as well. */
  | "revised"
  /** Any other difference. The ordinary checks refuse it. */
  | "changed";

function ownerWindow(value: unknown) {
  const match = /^(\d{1,15})-(\d{1,15})$/.exec(typeof value === "string" ? value : "");
  if (!match) return null;
  const window = { validFrom: Number(match[1]), expiresAt: Number(match[2]) };
  return window.validFrom < window.expiresAt ? window : null;
}

/** Whether the installed permission is valid at this time. Only decides how soon
 * a waiting song is looked at; the look itself proves the owner again. */
export function installedPermissionValid(
  grantJson: string | undefined,
  authorizationJson: string | undefined,
  nowMs: number,
) {
  if (!grantJson || !authorizationJson) return false;
  try {
    const grant = validateOwnerGrant(JSON.parse(grantJson)),
      { authorization } = ownerAuthorizationRecord(JSON.parse(authorizationJson)),
      now = Math.floor(nowMs / 1000);
    return [grant, authorization].every((window) => now >= window.validFrom && now < window.expiresAt);
  } catch {
    return false;
  }
}

/** What the owner's permission means for one saved job. Reads nothing. */
export function publicationPermission(
  authority: Record<string, unknown>,
  ports: ExecutionPorts,
  ownerAuthorization: unknown,
  nowSeconds: number,
): PublicationPermission {
  const grant = ports.release.ownerGrant;
  if (!grant || !authority.execution) return "current";
  const stored = object(authority.execution);
  const present = publicationExecutionProfile(ports) as OwnerProfile;
  if (stored.schema !== present.schema) return "changed";
  let end = grant.expiresAt, start = grant.validFrom;
  try {
    const { authorization } = ownerAuthorizationRecord(ownerAuthorization);
    end = Math.min(end, authorization.expiresAt);
    start = Math.max(start, authorization.validFrom);
  } catch {
    // The ordinary checks refuse a missing or damaged authorization.
    return "current";
  }
  if (canonical(stored) === canonical(present))
    return nowSeconds >= end ? "ended" : "current";
  const window = ownerWindow(stored.ownerWindow);
  if (!window || !isPriorBudgetPeriod(window, grant)) return "changed";
  const posting = object(stored.posting);
  // Owner, publisher, configuration, services and every limit stay bound.
  const moved = {
    ...stored,
    ownerWindow: present.ownerWindow,
    posting: { ...posting, period: present.posting.period, expiresAt: present.posting.expiresAt },
  };
  const same = canonical(moved) === canonical(present);
  if (!same && stored.ownerScope !== present.ownerScope) return "changed";
  // A renewal that is not valid yet, or no longer, lets nobody start again.
  if (nowSeconds < start || nowSeconds >= end) return "ended";
  return same ? "renewed" : "revised";
}
