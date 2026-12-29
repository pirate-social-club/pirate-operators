import type { Address, Hex } from "viem";
import {
  accountSession, isMemberAction, namedAccountSession, namedSignInEnd, type AccountSession,
} from "../packages/community/accounts.ts";
import { isBlocked } from "../packages/community/blocks.ts";
import { bytes32, CommunityError, insist } from "../packages/community/common.ts";
import { address } from "../packages/community/manifest-core.ts";
import { periodOf, type SongKey } from "../packages/protocol/records.ts";
import type { Web2CommunityDeploymentProfile } from "./community-deployment-profile.ts";
import { launchObservation, type LaunchEntry } from "./launch-leaderboard-evidence.ts";
import { readSongLeaderboard, type SongLeaderboardHost } from "./launch-leaderboard-read.ts";
import { launchLeaderboard, type LaunchObservation } from "./launch-leaderboard.ts";
import { songChange, songChangeKey } from "./song-changes.ts";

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
  /** Set for the server's own count. Its days were verified against the evidence
   * when they were counted, so a read checks only who the members are now. */
  members?: readonly LaunchMember[];
  /** Fence the entire generation, including policy, publication, sources, bindings and consent. */
  stillCurrent(): Promise<boolean>;
}

export type LaunchMember = Pick<LaunchEntry, "accountId" | "bindingId" | "learner" | "handle">;

// The installed source is launch-days.ts. The verifier owns launch approval,
// historical policies, thresholds, canonical evidence and the durable journal.
export interface LaunchAuthority {
  verified: true;
  installationId: Hex;
  config: SongLeaderboardHost["config"];
  replay(song: SongKey, through: number): Promise<LaunchReplay | null>;
}

const unavailable = { kind: "unavailable" } as const;
const changed = "launch_snapshot_unavailable";

type Bound = Pick<LaunchEntry, "accountId" | "bindingId" | "learner">;

// Every binding has the same namespace and network. The plus keeps SQLite from
// choosing the index on those two, which reads all bindings once per member.
const mossBinding = "+b.namespace='moss' AND +b.network=6343";

/** Whether each account is blocked. Refuses unless every one has exactly this binding. */
async function blocks(db: D1Database, members: readonly Bound[]) {
  const accounts = [...new Set(members.map(member => member.accountId))];
  const rows = await db.prepare(
    `SELECT b.account_id,b.binding_id,b.subject,${isBlocked("b.account_id")} AS blocked
     FROM json_each(?) e CROSS JOIN credential_bindings b ON b.account_id=e.value
     JOIN community_accounts a ON a.account_id=b.account_id
     WHERE ${mossBinding}`,
  ).bind(JSON.stringify(accounts)).all<{ account_id: string; binding_id: string; subject: string; blocked: number }>();
  const found = new Map(rows.results.map(row => [row.account_id, row]));
  insist(rows.success && rows.results.length === accounts.length && found.size === accounts.length &&
    members.every(({ accountId, bindingId, learner }) => {
      const row = found.get(accountId);
      return row?.binding_id === bindingId && row.subject === address(learner);
    }), changed);
  return new Map([...found].map(([account, row]) => [account, row.blocked === 1]));
}

const binding = async (db: D1Database, accountId: string, bindingId: string, learner: Address) =>
  (await blocks(db, [{ accountId, bindingId, learner }])).get(accountId);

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
    Array.isArray(replay.entries) && !(replay.members && replay.entries.length), changed);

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

/** Private qualification and recovery hook. Never run on a board read.
 * Records exactly the replayed results and leaves the song's other days alone.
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

type CheckedBinding = Bound & { blocked: boolean };

async function attribution(db: D1Database, replay: LaunchReplay) {
  insist(replay.attributionVerified === true, changed);
  const handles = new Map<string, string | null>();
  const bindings = new Map<string, CheckedBinding>();
  const members = replay.members ?? replay.entries;
  const blockedAccounts = await blocks(db, members);
  for (const { accountId, bindingId, learner, handle } of members) {
    const blocked = blockedAccounts.get(accountId) === true;
    insist(handle === null || (typeof handle === "string" && handle.trim() &&
      !handle.includes(accountId) && !handle.includes(bindingId)), changed);
    const visible = blocked ? null : handle;
    insist(!handles.has(learner) || handles.get(learner) === visible, changed);
    handles.set(learner, visible);
    const prior = bindings.get(accountId);
    insist(!prior || (prior.bindingId === bindingId && prior.learner === learner && prior.blocked === blocked), changed);
    bindings.set(accountId, { accountId, bindingId, learner, blocked });
  }
  return { handles, bindings };
}

interface NamedBoard {
  origin: string;
  recheck(): Promise<void>;
}

// A local withdrawal, block or logout can commit while another binding is being read.
// Check the local inputs together on the primary after the last authority call.
async function stillReadable(
  db: D1Database, replay: LaunchReplay, bindings: Map<string, CheckedBinding>,
  active: AccountSession, installationOrigin: string, named?: NamedBoard,
) {
  const expected = [...bindings.values()];
  expected.push({ accountId: active.account_id, bindingId: active.binding_id, learner: active.wallet, blocked: false });
  if (await replay.stillCurrent() !== true) return false;
  if (named) {
    await named.recheck();
    if (await replay.stillCurrent() !== true) return false;
  }
  // memberAccess admits only revision 2. A newer configuration can settle during replay.
  const row = await db.withSession("first-primary").prepare(
    `SELECT 1 AS ok FROM community_sessions s
     JOIN application_identity i ON i.id=1 AND i.community_id=s.community_id AND i.community_origin=?
     JOIN community_accounts viewer ON viewer.account_id=s.account_id AND viewer.author_id=?
     WHERE s.session_hash=? AND s.community_id=? AND s.community_origin=? AND s.account_id=? AND s.binding_id=?
       AND s.expires_at=? AND s.csrf_token=?
       ${named ? `AND NOT EXISTS (
         SELECT 1 FROM public_configurations WHERE community_id=s.community_id AND revision>2
       )` : ""}
       AND NOT EXISTS (SELECT 1 FROM karaoke_state WHERE key=${songChangeKey("s.community_id", "?")}
         AND json_type(value,'$.withdrawnAt') IS NOT NULL)
       AND NOT EXISTS (
         SELECT 1 FROM json_each(?) e WHERE NOT EXISTS (
           SELECT 1 FROM credential_bindings b JOIN community_accounts a ON a.account_id=b.account_id
           WHERE b.account_id=json_extract(e.value,'$.accountId') AND ${mossBinding}
           GROUP BY b.account_id HAVING count(*)=1 AND b.binding_id=json_extract(e.value,'$.bindingId')
             AND b.subject=json_extract(e.value,'$.learner')
             AND ${isBlocked("b.account_id")}=json_extract(e.value,'$.blocked')
         )
       )`,
  ).bind(installationOrigin, active.author_id, active.session_hash, replay.song.communityId,
    named?.origin ?? installationOrigin, active.account_id, active.binding_id, active.expires_at,
    active.csrf_token, replay.song.postId, JSON.stringify(expected)).first();
  return !!row;
}

export async function launchSongBoard(
  request: Request, db: D1Database, deployment: Web2CommunityDeploymentProfile, postId: Hex,
  authority: LaunchAuthority, now: () => number,
  named?: NamedBoard,
): ReturnType<typeof readSongLeaderboard> {
  const context = { communityId: deployment.directoryProfile.communityId, origin: deployment.origin };
  if (isMemberAction(request)) return unavailable;
  const session = () => named
    ? namedAccountSession(request, db, { ...context, origin: named.origin }, now(), "action")
    : accountSession(request, db, context, now());
  // Preserve the named action's initial 401/403. Later failures discard the board.
  const member = named ? await session() : undefined;
  let viewer: AccountSession;
  try {
    viewer = member ?? await session();
    if (await binding(db, viewer.account_id, viewer.binding_id, viewer.wallet)) return unavailable;
  } catch (error) {
    return error instanceof CommunityError && error.code === "session_required" ? { kind: "signed-out" } : unavailable;
  }
  try {
    const { song, config, replay, evaluatedAt, observations, current } =
      await prepare(db, deployment, postId, authority, now);
    const { handles } = await attribution(db, replay);
    return await readSongLeaderboard(song, {
      db, config,
      snapshot: async () => ({
        song: replay.song, viewer: viewer.wallet, evaluatedAt, complete: replay.complete, handles,
        ...(replay.members ? {} : { replay: [...observations.values()] }),
        stillCurrent: async () => {
          if (!await current()) return false;
          const { handles: latest, bindings } = await attribution(db, replay);
          for (const [learner, handle] of handles) if (latest.get(learner) !== handle) return false;
          const active = await session();
          if (await binding(db, active.account_id, active.binding_id, active.wallet)) return false;
          if (!await stillReadable(db, replay, bindings, active, context.origin, named)) return false;
          const end = now();
          return active.session_hash === viewer.session_hash && active.account_id === viewer.account_id &&
            active.binding_id === viewer.binding_id && active.wallet === viewer.wallet &&
            active.author_id === viewer.author_id && active.csrf_token === viewer.csrf_token &&
            (!named || (active.expires_at === viewer.expires_at && namedSignInEnd(active) > end)) &&
            active.expires_at > end && periodOf(Math.floor(end / 1000)) === periodOf(evaluatedAt);
        },
      }),
    });
  } catch {
    return unavailable;
  }
}
