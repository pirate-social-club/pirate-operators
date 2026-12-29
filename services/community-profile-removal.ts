import { authenticatedWrite, sessionOrigin } from "../packages/community/accounts.ts";
import {
  bytes32,
  exact,
  insist,
  integer,
  jsonBody,
  text,
} from "../packages/community/common.ts";
import { retireProfileImage } from "../packages/community-profile/media.ts";
import { mediaPath } from "../packages/community-profile/validation.ts";
import type { CommunityProfilePorts } from "./community-profiles.ts";

export async function removeProfileMedia(
  request: Request,
  {
    db,
    context,
    media,
    freshController,
    now = Date.now,
  }: CommunityProfilePorts,
) {
  const session = await authenticatedWrite(request, db, context);
  const body = await jsonBody(request, 1024);
  exact(body, ["mediaRef", "expectedRevision"]);
  const ref = text(body.mediaRef, 512);
  const match = mediaPath.exec(ref);
  insist(match, "invalid_profile_media");
  const author = bytes32(match[1]);
  const column = match[2] === "avatar" ? "avatar_ref" : "cover_ref";
  const revision = integer(
    body.expectedRevision,
    1,
    Number.MAX_SAFE_INTEGER - 1,
  );

  // Same controller role as the private Dance catalogue's operator check.
  insist(freshController, "fresh_community_authority_required", 503);
  const controller = (await freshController()).toLowerCase();
  insist(
    session.wallet.toLowerCase() === controller,
    "profile_operator_required",
    403,
  );

  // Recheck the session and binding after the authority read. Neither a
  // replacement nor an unrelated profile edit may be lost to this command.
  const result = await db
    .prepare(
      `UPDATE community_profiles SET ${column}=NULL, revision=revision+1
     WHERE community_id=? AND account_id=(SELECT account_id FROM community_accounts WHERE author_id=?)
       AND revision=? AND ${column}=?
       AND EXISTS (SELECT 1 FROM community_sessions s
         JOIN credential_bindings b ON b.binding_id=s.binding_id AND b.account_id=s.account_id
         JOIN application_identity i ON i.id=1 AND i.community_id=s.community_id AND i.community_origin=?
         WHERE s.session_hash=? AND s.account_id=? AND s.binding_id=? AND s.csrf_token=?
           AND s.community_id=? AND s.community_origin=? AND s.expires_at>?
           AND b.namespace='moss' AND b.network=6343 AND b.subject=?)`,
    )
    .bind(
      context.communityId,
      author,
      revision,
      ref,
      context.origin,
      session.session_hash,
      session.account_id,
      session.binding_id,
      session.csrf_token,
      context.communityId,
      sessionOrigin(request, context),
      now(),
      controller,
    )
    .run();
  if (!result.meta.changes) {
    await authenticatedWrite(request, db, context);
    insist(false, "profile_revision_conflict", 409);
  }
  if (media) await retireProfileImage(media, context.communityId, ref);
  return { revision: revision + 1 };
}
