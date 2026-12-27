import type { Address, Hex } from "viem";
import { accountSession, isMemberAction, type AccountSession } from "../packages/community/accounts.ts";
import { isBlocked } from "../packages/community/blocks.ts";
import { bytes32, CommunityError, insist } from "../packages/community/common.ts";
import { address } from "../packages/community/manifest-core.ts";
import { periodOf, type SongKey } from "../packages/protocol/records.ts";
import type { Web2CommunityDeploymentProfile } from "./community-deployment-profile.ts";
import { launchObservation, type LaunchEntry } from "./launch-leaderboard-evidence.ts";
import { readSongLeaderboard, type SongLeaderboardHost } from "./launch-leaderboard-read.ts";
import { launchLeaderboard, type LaunchObservation } from "./launch-leaderboard.ts";
import { songChange } from "./song-changes.ts";

// Private, immutable server snapshot. Complete means continuous coverage of every
// selected activity, including pending, corrected, withdrawn and orphaned decisions.
// Readability must be proved at this same head, never inferred from a local index.
export interface LaunchReplay {
  installationId: Hex;
  song: SongKey;
  readable: boolean;
  from: number;
  through: number;
  complete: boolean;
  attributionVerified: boolean;
  entries: readonly LaunchEntry[];
  /** Fence the entire generation, including policy, publication, sources, bindings and consent. */
  stillCurrent(): Promise<boolean>;
}

// No default implementation. The verifier owns launch approval, historical
// policies, thresholds, canonical evidence and the durable source journal.
export interface LaunchAuthority {
  verified: true;
  installationId: Hex;
  config: SongLeaderboardHost["config"];
  replay(song: SongKey, through: number): Promise<LaunchReplay | null>;
}

const unavailable = { kind: "unavailable" } as const;
const changed = "launch_snapshot_unavailable";

async function binding(db: D1Database, accountId: string, bindingId: string, learner: Address) {
  const rows = await db.prepare(
    `SELECT b.binding_id,b.subject,${isBlocked("b.account_id")} AS blocked
     FROM credential_bindings b JOIN community_accounts a ON a.account_id=b.account_id
     WHERE b.account_id=? AND b.namespace='moss' AND b.network=6343 LIMIT 2`,
  ).bind(accountId).all<{ binding_id: string; subject: string; blocked: number }>();
  insist(rows.success && rows.results.length === 1 && rows.results[0].binding_id === bindingId &&
    rows.results[0].subject === address(learner), changed);
  return rows.results[0].blocked === 1;
}

async function prepare(
  db: D1Database, deployment: Web2CommunityDeploymentProfile, postId: Hex,
  authority: LaunchAuthority, now: () => number,
) {
  const { chainId, communityId, installationId } = deployment.directoryProfile;
  const song = { chainId, communityId, posts: deployment.posts.address, postId: bytes32(postId) };
  const { config } = authority;
  const evaluatedAt = Math.floor(now() / 1000);
  insist(authority.verified === true && authority.installationId === bytes32(installationId) &&
    chainId === 6343 && config.chainId === chainId && config.communityId === communityId &&
    config.posts.toLowerCase() === song.posts.toLowerCase() && evaluatedAt >= config.launchAt &&
    config.policies.size > 0, changed);
  for (const [policy, activity] of config.policies) {
    bytes32(policy);
    insist(["study", "karaoke", "dance"].includes(activity), changed);
  }
  const replay = await authority.replay(song, evaluatedAt);
  insist(replay && replay.installationId === installationId && replay.complete === true &&
    replay.readable === true && replay.from === config.launchAt && replay.through === evaluatedAt &&
    replay.song.chainId === chainId && replay.song.communityId === communityId &&
    replay.song.posts.toLowerCase() === song.posts.toLowerCase() && replay.song.postId === song.postId &&
    Array.isArray(replay.entries), changed);

  const observations = new Map<Hex, LaunchObservation>();
  for (const entry of replay.entries) {
    const observation = await launchObservation(db, song, entry);
    insist(!observations.has(observation.id), changed);
    observations.set(observation.id, observation);
  }
  const current = async () => {
    insist(await replay.stillCurrent() === true, changed);
    const identity = await db.prepare(
      "SELECT 1 AS ok FROM application_identity WHERE id=1 AND community_id=? AND community_origin=?",
    ).bind(communityId, deployment.origin).first();
    insist(identity && (await songChange(db, communityId, postId)).withdrawnAt === undefined, changed);
    const at = Math.floor(now() / 1000);
    return at >= evaluatedAt && periodOf(at) === periodOf(evaluatedAt);
  };
  return { config, song, evaluatedAt, replay, observations, current };
}

/** Private qualification and recovery hook. Never run on a browser read.
 * A failed or interrupted run requires replay from the authoritative journal. */
export async function recordLaunchDays(
  db: D1Database, deployment: Web2CommunityDeploymentProfile, postId: Hex,
  authority: LaunchAuthority, now = Date.now,
) {
  const { config, replay, observations, current } = await prepare(db, deployment, postId, authority, now);
  await attribution(db, replay);
  const service = launchLeaderboard(db, config, async ref => {
    const observation = observations.get(ref.id);
    insist(observation && observation.activity === ref.activity, changed);
    return observation;
  });
  insist(await current(), changed);
  for (const observation of observations.values()) await service.reconcile(observation);
  await service.confirmReplay(postId, [...observations.values()]);
  insist(await current(), changed);
}

async function attribution(db: D1Database, replay: LaunchReplay) {
  insist(replay.attributionVerified === true, changed);
  const handles = new Map<string, string | null>();
  for (const { accountId, bindingId, learner, handle } of replay.entries) {
    const blocked = await binding(db, accountId, bindingId, learner);
    insist(handle === null || (typeof handle === "string" && handle.trim() &&
      !handle.includes(accountId) && !handle.includes(bindingId)), changed);
    const visible = blocked ? null : handle;
    insist(!handles.has(learner) || handles.get(learner) === visible, changed);
    handles.set(learner, visible);
  }
  return handles;
}

export async function launchSongBoard(
  request: Request, db: D1Database, deployment: Web2CommunityDeploymentProfile, postId: Hex,
  authority: LaunchAuthority, now: () => number,
): ReturnType<typeof readSongLeaderboard> {
  const context = { communityId: deployment.directoryProfile.communityId, origin: deployment.origin };
  const session = () => accountSession(request, db, context, now());
  let viewer: AccountSession;
  try {
    // Named dispatch retains an earlier session. This route needs a fresh cookie lookup.
    if (isMemberAction(request)) return unavailable;
    viewer = await session();
    if (await binding(db, viewer.account_id, viewer.binding_id, viewer.wallet)) return unavailable;
  } catch (error) {
    return error instanceof CommunityError && error.code === "session_required" ? { kind: "signed-out" } : unavailable;
  }
  try {
    const { song, config, replay, evaluatedAt, observations, current } =
      await prepare(db, deployment, postId, authority, now);
    const handles = await attribution(db, replay);
    return await readSongLeaderboard(song, {
      db, config,
      snapshot: async () => ({
        song: replay.song, viewer: viewer.wallet, evaluatedAt, complete: replay.complete, handles,
        replay: [...observations.values()],
        stillCurrent: async () => {
          if (!await current()) return false;
          const latest = await attribution(db, replay);
          for (const [learner, handle] of handles) if (latest.get(learner) !== handle) return false;
          const active = await session();
          if (await binding(db, active.account_id, active.binding_id, active.wallet)) return false;
          const end = now();
          return active.session_hash === viewer.session_hash && active.account_id === viewer.account_id &&
            active.binding_id === viewer.binding_id && active.wallet === viewer.wallet &&
            active.expires_at > end && periodOf(Math.floor(end / 1000)) === periodOf(evaluatedAt);
        },
      }),
    });
  } catch {
    return unavailable;
  }
}
