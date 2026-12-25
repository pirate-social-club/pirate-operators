import { createHash } from "node:crypto";
import type { AccountSession } from "../community/accounts.ts";
import {
  CommunityError,
  hashJson,
  insist,
  token,
} from "../community/common.ts";
import { hasMediaRoom, type MediaRoom } from "../community-media/room.ts";
import type { ProfileMutationReceipt } from "./contracts.ts";
import { encodeProfilePng } from "./png.ts";
import type { CommunityProfileStore } from "./store.ts";
import {
  limits,
  mediaPath,
  slots,
  type Slot,
  type profileMutation,
} from "./validation.ts";

const key = (community: string, path: string) =>
  `profile-media/${community}${path}`;

// Cleanup is best effort for uncommitted and superseded images.
export async function retireProfileImage(
  bucket: R2Bucket,
  community: string,
  path: string,
) {
  try {
    await bucket.delete(key(community, path));
  } catch {
    // D1 controls public visibility even when storage is unavailable.
  }
}

// The public version commits to the sanitized bytes and a fresh nonce. Even
// identical concurrent uploads have independent lifetimes and cleanup keys.
const version = (nonce: string, png: Uint8Array) =>
  createHash("sha256").update(nonce).update(png).digest("hex");

export async function readProfileImage(
  bucket: R2Bucket,
  community: string,
  path: string,
) {
  const match = mediaPath.exec(path);
  if (!match) return null;
  const [maxWidth, maxHeight] = limits[match[2] as Slot];
  const object = await bucket.get(key(community, path));
  const nonce = object?.customMetadata?.nonce;
  // RGBA scanlines plus headroom for the PNG envelope and DEFLATE expansion.
  if (
    !object ||
    !nonce ||
    !/^[0-9a-f]{64}$/.test(nonce) ||
    object.size > (maxWidth * 4 + 1) * maxHeight + 65536
  )
    return null;
  const png = await object.arrayBuffer();
  return png.byteLength === object.size &&
    version(nonce, new Uint8Array(png)) === match[3]
    ? png
    : null;
}

export async function saveProfile(
  store: CommunityProfileStore,
  session: AccountSession,
  { fields, images }: ReturnType<typeof profileMutation>,
  bucket: R2Bucket | undefined,
  now: () => number,
  room?: MediaRoom,
) {
  const community = store.context.communityId;
  // Preserve the metadata-only command hash. The journal never contains pixels,
  // base64 or storage nonces. Replay does not depend on retired R2 objects.
  const uploads = Object.entries(images).map(
    ([slot, { width, height, pixels }]) => ({
      slot,
      width,
      height,
      sha256: createHash("sha256").update(pixels).digest("hex"),
    }),
  );
  const hash = hashJson({
    community,
    account: session.account_id,
    body: fields,
    ...(uploads.length ? { uploads } : {}),
  });
  const replay = () => store.receipt(session, fields.mutationId, hash);
  const known = await replay();
  if (known) return known;
  const before = await store.owner(session);
  if (before.revision !== fields.expectedRevision) {
    const concurrent = await replay();
    if (concurrent) return concurrent;
    throw new CommunityError("profile_revision_conflict", 409);
  }
  if (uploads.length) insist(bucket, "profile_media_unavailable", 409);
  for (const slot of slots) {
    const ref = fields[`${slot}Ref`];
    if (
      ref &&
      !(
        bucket &&
        ref === before[`${slot}Ref`] &&
        ref.startsWith(
          `/api/public/authors/${session.author_id}/media/${slot}/`,
        ) &&
        (await readProfileImage(bucket, community, ref))
      )
    ) {
      const concurrent = await replay();
      if (concurrent) return concurrent;
      throw new CommunityError("profile_media_unavailable", 409);
    }
  }

  const pngs = slots.flatMap((slot) => {
    const image = images[slot];
    return image ? [{ slot, png: encodeProfilePng(image) }] : [];
  });
  // Pictures lie on the same disk as videos and never use up its reserve.
  if (pngs.length)
    insist(
      await hasMediaRoom(
        room,
        pngs.reduce((bytes, { png }) => bytes + png.byteLength, 0),
      ),
      "media_capacity_full",
      429,
    );
  const resolved = { ...fields };
  const staged: string[] = [];
  let result: ProfileMutationReceipt | null = null;
  let uncertain = false;
  try {
    for (const { slot, png } of pngs) {
      if (!bucket) continue;
      const nonce = token();
      const path = `/api/public/authors/${session.author_id}/media/${slot}/${version(nonce, png)}.png`;
      staged.push(path);
      const saved = await bucket.put(key(community, path), png, {
        httpMetadata: { contentType: "image/png" },
        customMetadata: { nonce },
      });
      insist(
        saved && (await readProfileImage(bucket, community, path)),
        "profile_media_not_stored",
        503,
      );
      resolved[`${slot}Ref`] = path;
    }
    try {
      result = await store.write(session, resolved, now(), hash);
    } catch (error) {
      if (error instanceof CommunityError && error.status < 500) throw error;
      // A lost D1 acknowledgement can follow a commit. Keep staged bytes if
      // the authoritative receipt cannot be read, even if that leaves an orphan.
      uncertain = true;
      try {
        result = await replay();
      } catch (recoveryError) {
        // A different command won this mutation ID. Only our staged images
        // are disposable. A failed read leaves the commit outcome unknown.
        if (
          recoveryError instanceof CommunityError &&
          recoveryError.status === 409
        )
          uncertain = false;
        throw recoveryError;
      }
      uncertain = false;
      if (!result) throw error;
    }
    return result;
  } finally {
    if (bucket && !uncertain) {
      // Current D1 refs alone grant public access. A failed best-effort delete
      // cannot make superseded media public or roll back a committed profile.
      const retired = [...staged];
      if (result)
        for (const slot of slots) {
          const old = before[`${slot}Ref`];
          if (
            old &&
            mediaPath.test(old) &&
            old.startsWith(
              `/api/public/authors/${session.author_id}/media/${slot}/`,
            )
          )
            retired.push(old);
        }
      for (const path of retired)
        if (
          path !== result?.profile.avatarRef &&
          path !== result?.profile.coverRef
        )
          await retireProfileImage(bucket, community, path);
    }
  }
}
