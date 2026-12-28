import type { Address, Hex } from "viem";
import { bytes32, CommunityError, hashJson, insist } from "../packages/community/common.ts";
import { fallbackUserName } from "../packages/community/fallback-name.ts";
import { isHeldProfileText } from "../packages/community-profile/store.ts";
import { DanceStore } from "../packages/dance/store.ts";
import { digest, verify, type Signed, type Ticket } from "../packages/protocol/index.ts";
import type { KaraokeResultBody } from "../packages/protocol/payments.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import {
  qualifiesStudyV5Outcomes, STUDY_V5_RESULT_SIGNING_KIND, STUDY_V5_REWARD_RESULT_PREFIX,
  validateStudyPrivateV5ResultBody, type StudyPrivateV5ResultBody,
} from "../packages/study/private-v5.ts";
import type { Web2CommunityDeploymentProfile } from "./community-deployment-profile.ts";
import { pinKaraokeOwner } from "./karaoke-community.ts";
import type { LaunchEntry } from "./launch-leaderboard-evidence.ts";
import {
  recordLaunchDays, type LaunchAuthority, type LaunchMember, type LaunchReplay,
} from "./launch-leaderboard-host.ts";
import { launchDayPrefix, launchLeaderboard, type LaunchReference } from "./launch-leaderboard.ts";
import { songChangeKey } from "./song-changes.ts";

// The installed source of the song leaderboard. Results stay in karaoke_state
// when a lesson is emptied after 30 days, and the days counted from them stay
// beside them, so backups, upgrades and returns carry both without a migration.

/** What earns the day is what earns a reward entry. A rule that changes needs a new policy. */
const policy = (activity: LaunchReference["activity"], rule: string) =>
  hashJson({ schema: "pirate.launch-day-policy/1", activity, rule }) as Hex;
const policies = {
  study: policy("study", "completed, nothing unattempted, something graded"),
  karaoke: policy("karaoke", "completed performance, something assessed"),
  dance: policy("dance", "canonical pass, on the day it was submitted"),
};
const byPolicy = new Map(Object.entries(policies).map(([activity, hash]) =>
  [hash, activity as LaunchReference["activity"]]));

const karaokePrefix = "publicKaraokeResult:";
const counted = "launchDayCounted:";
const startKey = (communityId: string) => "launchDayStart:v1:" + communityId;
const range = (prefix: string) => [prefix, prefix.slice(0, -1) + ";"] as const;
const songOf = ({ posts, directoryProfile: { chainId, communityId } }: Web2CommunityDeploymentProfile) =>
  ({ chainId, communityId, posts: posts.address });

export interface LaunchSource {
  /** Signs Study and Karaoke results. */
  operator: Address;
  /** Signs Karaoke tickets. Without it only Study is counted. */
  issuer?: Address;
  dance?: boolean;
}

/** Undefined until the first count: results before it are not included. */
async function launchAuthority(
  db: D1Database, deployment: Web2CommunityDeploymentProfile,
  replay: (from: number) => Pick<LaunchReplay, "entries" | "members"> | Promise<Pick<LaunchReplay, "entries" | "members">>,
  readable: (postId: Hex) => Promise<boolean> = async () => true,
): Promise<LaunchAuthority | undefined> {
  const { communityId, installationId } = deployment.directoryProfile;
  const row = await db.prepare("SELECT value FROM karaoke_state WHERE key=?")
    .bind(startKey(communityId)).first<{ value: string }>();
  if (!row) return;
  const { at } = JSON.parse(row.value) as { at: number };
  return {
    verified: true, installationId: bytes32(installationId),
    config: { ...songOf(deployment), launchAt: at, policies: byPolicy },
    replay: async (song, through) => ({
      installationId: bytes32(installationId), song, from: at, through, complete: true, attributionVerified: true,
      readable: await readable(song.postId), ...await replay(at),
      // Members, blocks, names and the song are rechecked together after the read.
      stillCurrent: async () => true,
    }),
  };
}

/** The counted days of one song and the members who earned them, for its board. */
export function songBoardAuthority(
  db: D1Database, deployment: Web2CommunityDeploymentProfile, postId: Hex,
  readable: (postId: Hex) => Promise<boolean>,
) {
  const { communityId } = deployment.directoryProfile;
  return launchAuthority(db, deployment, async () => {
    // CROSS JOIN keeps SQLite on this order: each learner's sign-in by its address.
    // The other way round it reads all learners once per sign-in.
    const rows = await db.prepare(
      `SELECT b.account_id,b.binding_id,b.subject,a.author_id,
         CASE WHEN NOT ${isHeldProfileText("p.community_id", "p.account_id")} THEN p.display_name END AS name
       FROM (SELECT DISTINCT json_extract(value,'$.learner') AS learner FROM karaoke_state
         WHERE key>=? AND key<? AND json_extract(value,'$.postId')=?) d
       CROSS JOIN credential_bindings b ON b.namespace='moss' AND b.network=6343 AND b.subject=d.learner
       JOIN community_accounts a ON a.account_id=b.account_id
       LEFT JOIN community_profiles p ON p.account_id=a.account_id AND p.community_id=?`,
    ).bind(...range(launchDayPrefix(songOf(deployment))), postId, communityId)
      .all<{ account_id: string; binding_id: string; subject: Address; author_id: string; name: string | null }>();
    return {
      entries: [],
      members: rows.results.map((row): LaunchMember => {
        // One member's name must never take the board from everybody.
        const name = row.name?.replace(/\s+/g, " ").trim();
        const shown = name && !/0x[0-9a-f]{6,}|[\x00-\x1f\x7f]/i.test(name) &&
          !name.includes(row.account_id) && !name.includes(row.binding_id);
        return { accountId: row.account_id, bindingId: row.binding_id, learner: row.subject,
          handle: shown ? name : fallbackUserName(row.author_id) };
      }),
    };
  }, readable);
}

interface Found {
  /** Its key says that it has been counted, at this version. */
  key: string;
  version: number;
  postId: Hex;
  entry(): Promise<LaunchEntry>;
}

function study(value: string, { operator }: LaunchSource, chainId: number, key: string): Found {
  const { postId, lessonId, result } = JSON.parse(value) as
    { postId: Hex; lessonId: string; result: Signed<StudyPrivateV5ResultBody> };
  return { key, version: 1, postId, entry: async () => {
    const { body, outcomes } = validateStudyPrivateV5ResultBody(
      await verify(result, STUDY_V5_RESULT_SIGNING_KIND, operator, chainId));
    return {
      activity: "study", sourceId: lessonId, version: 1, verified: true, handle: null,
      accountId: body.accountId, bindingId: "", learner: body.learner, operator, profileHash: body.profileHash,
      outcome: qualifiesStudyV5Outcomes(outcomes) ? "qualified" : "ineligible",
      policy: policies.study, evidence: digest(result),
    };
  } };
}

function karaoke(db: D1Database, value: string, { operator, issuer }: LaunchSource, chainId: number, key: string): Found {
  const { postId, result } = JSON.parse(value) as { postId: Hex; result: Signed<KaraokeResultBody> };
  return { key, version: 1, postId, entry: async () => {
    insist(issuer, "launch_evidence_mismatch");
    const sourceId = bytes32(result.body.ticketId);
    const ticket = await db.prepare("SELECT value FROM karaoke_state WHERE key=?")
      .bind("ticket:" + sourceId).first<{ value: string }>();
    insist(ticket, "missing_launch_evidence");
    const accountId = await pinKaraokeOwner(db,
      await verify(JSON.parse(ticket.value) as Signed<Ticket>, "ticket", issuer, chainId));
    const { status, lines, participant } = result.body;
    return {
      activity: "karaoke", sourceId, version: 1, verified: true, handle: null,
      accountId, bindingId: "", learner: participant.toLowerCase() as Address, operator, issuer,
      outcome: status === "completed" && lines.some(line => line.status === "assessed") ? "qualified" : "ineligible",
      policy: policies.karaoke, evidence: digest(result),
    };
  } };
}

async function results(
  db: D1Database, deployment: Web2CommunityDeploymentProfile, source: LaunchSource, from: number, limit: number,
) {
  const { chainId, communityId } = songOf(deployment);
  const found: Found[] = [];
  for (const [prefix, at, read] of [
    [STUDY_V5_REWARD_RESULT_PREFIX, "completedAt", (value: string, key: string) => study(value, source, chainId, key)],
    ...(source.issuer ? [[karaokePrefix, "performanceEndedAt",
      (value: string, key: string) => karaoke(db, value, source, chainId, key)] as const] : []),
  ] as const) {
    // A withdrawn song waits: its results count again when it is back.
    const rows = await db.prepare(
      `SELECT r.key,r.value FROM karaoke_state r WHERE r.key>=? AND r.key<?
         AND NOT EXISTS(SELECT 1 FROM karaoke_state c WHERE c.key='${counted}'||r.key)
         AND json_extract(r.value,'$.result.body.${at}')>=?
         AND NOT EXISTS(SELECT 1 FROM karaoke_state w WHERE w.key=${songChangeKey("?", "json_extract(r.value,'$.postId')")}
           AND json_type(w.value,'$.withdrawnAt') IS NOT NULL)
       ORDER BY r.key LIMIT ?`,
    ).bind(...range(prefix), from, communityId, limit).all<{ key: string; value: string }>();
    found.push(...rows.results.map(row => read(row.value, row.key)));
  }
  return found;
}

/** Each Dance whose newest decision has not been counted. Observations are only
 * ever added and a dance is denied once, so their number orders the decisions. */
async function dances(db: D1Database, deployment: Web2CommunityDeploymentProfile, limit: number): Promise<Found[]> {
  const song = songOf(deployment);
  // A withdrawn song waits here too: its dances count when it is back.
  const posts = await db.prepare(
    `SELECT DISTINCT p.post_id FROM public_post_revisions p WHERE p.community_id=?
       AND NOT EXISTS(SELECT 1 FROM karaoke_state w WHERE w.key=${songChangeKey("p.community_id", "p.post_id")}
         AND json_type(w.value,'$.withdrawnAt') IS NOT NULL)`,
  ).bind(song.communityId).all<{ post_id: Hex }>();
  const songs = new Map(posts.results.map(({ post_id: postId }) => [songKeyOf({ ...song, postId }), postId]));
  const rows = await db.prepare(
    // The observations have no index by dance, so they are read once for all.
    `WITH seen AS MATERIALIZED (
       SELECT review_id,MAX(rowid) AS newest,count(*) AS observed FROM dance_chain_observations GROUP BY review_id
     )
     SELECT r.review_id,json_extract(c.capture_json,'$.songKey') AS song_key,s.observed+r.local_denied AS version
     FROM seen s CROSS JOIN dance_reviews r ON r.review_id=s.review_id
     LEFT JOIN karaoke_state k ON k.key='${counted}dance:'||r.review_id
     JOIN dance_captures c ON c.capture_id=r.review_id
     JOIN dance_chain_observations o ON o.rowid=s.newest
     WHERE r.community_id=? AND json_extract(k.value,'$.version') IS NOT s.observed+r.local_denied
       AND (r.local_denied=1 OR json_extract(o.evidence_json,'$.finality')='safe' OR NOT json_extract(o.evidence_json,'$.canonical'))
       AND json_extract(c.capture_json,'$.songKey') IN (SELECT value FROM json_each(?))
     ORDER BY r.review_id LIMIT ?`,
  ).bind(song.communityId, JSON.stringify([...songs.keys()]), limit).all<{ review_id: Hex; song_key: Hex; version: number }>();
  return rows.results.flatMap(({ review_id: sourceId, song_key: songKey, version }): Found[] => {
    const postId = songs.get(songKey);
    if (!postId) return [];
    return [{ key: "dance:" + sourceId, version, postId, entry: async () => {
      const { capture, receipt, decision, canonical, localDenied } = await new DanceStore(db).review(sourceId);
      insist(decision && canonical, "missing_launch_evidence");
      const stands = !localDenied && canonical.canonical === true && canonical.removed === false;
      return {
        activity: "dance", sourceId, version, verified: true, handle: null,
        accountId: capture.learner.accountId, bindingId: "", learner: capture.learner.wallet as Address,
        sourceHash: canonical.source.sourceHash as Hex,
        outcome: !stands ? "invalidated" : canonical.verdict === "pass" ? "qualified" : "ineligible",
        policy: policies.dance, evidence: hashJson({ receipt, preimage: decision.preimage, observation: canonical }) as Hex,
      };
    } }];
  });
}

/** Trouble with the database or a moment that has passed. Anything else is the
 * result's own evidence, which stays as it is and must not hold up the next. */
const passing = (error: unknown) => error instanceof CommunityError
  ? error.code === "launch_snapshot_unavailable" || error.status >= 500
  : /SQLITE|\bD1_|database/i.test(`${Object(error).code} ${Object(error).message}`);

async function count(
  db: D1Database, deployment: Web2CommunityDeploymentProfile, found: Found, now: () => number,
) {
  let refused: string | undefined;
  try {
    const entry = await found.entry();
    const bound = await db.prepare(
      "SELECT binding_id FROM credential_bindings WHERE account_id=? AND namespace='moss' AND network=6343 AND subject=?",
    ).bind(entry.accountId, entry.learner).first<{ binding_id: string }>();
    insist(bound, "launch_evidence_mismatch");
    const authority = await launchAuthority(db, deployment,
      () => ({ entries: [{ ...entry, bindingId: bound.binding_id }] }));
    insist(authority, "launch_snapshot_unavailable");
    await recordLaunchDays(db, deployment, found.postId, authority, now);
  } catch (error) {
    if (passing(error)) throw error;
    refused = error instanceof CommunityError ? error.code : error instanceof Error ? error.message : "unknown";
    console.warn(JSON.stringify({ event: "launch_day_refused", key: found.key, code: refused }));
  }
  // Written last. An interrupted count is done again and changes nothing.
  await db.prepare("INSERT OR REPLACE INTO karaoke_state(key,value) VALUES(?,?)")
    .bind(counted + found.key, JSON.stringify({ version: found.version, refused })).run();
}

/** The next round, and with it the next step of a drawing, waits for this one. */
const ROUND_MS = 10_000;

/** Counts what has no count yet, a bounded number of each kind at a time and
 * nothing new after ROUND_MS. What is left is counted in the next round. */
export async function countLaunchDays(
  db: D1Database, deployment: Web2CommunityDeploymentProfile, source: LaunchSource, now = Date.now, limit = 50,
) {
  const { communityId } = deployment.directoryProfile, until = now() + ROUND_MS;
  await db.prepare("INSERT OR IGNORE INTO karaoke_state(key,value) VALUES(?,?)")
    .bind(startKey(communityId), JSON.stringify({ at: Math.floor(now() / 1000) })).run();
  const authority = await launchAuthority(db, deployment, () => ({ entries: [] }));
  insist(authority, "launch_snapshot_unavailable");
  const failures: unknown[] = [];
  for (const found of [
    ...await results(db, deployment, source, authority.config.launchAt, limit),
    ...(source.dance ? await dances(db, deployment, limit) : []),
  ]) {
    if (now() >= until) break;
    await count(db, deployment, found, now).catch((error: unknown) => failures.push(error));
  }
  if (failures.length) throw failures[0];
}

/** The streak screen after a lesson or a Karaoke take. Counts this one result if
 * the round has not done it yet, and answers only for the one that earned the day. */
async function resultStreak(
  db: D1Database, deployment: Web2CommunityDeploymentProfile,
  { activity, sourceId, prefix, id, read }: {
    activity: "study" | "karaoke"; sourceId: string; prefix: string; id: string;
    read(value: string, chainId: number, key: string): Found;
  },
  learner: Address, now: () => number,
) {
  const authority = await launchAuthority(db, deployment, () => ({ entries: [] }));
  if (!authority) return;
  const { chainId, communityId } = songOf(deployment);
  const row = await db.prepare(
    `SELECT r.key,r.value,EXISTS(SELECT 1 FROM karaoke_state c WHERE c.key='${counted}'||r.key) AS done
     FROM karaoke_state r WHERE r.key>=? AND r.key<? AND json_extract(r.value,'$.${id}')=?`,
  ).bind(...range(prefix + learner.toLowerCase() + ":"), sourceId)
    .first<{ key: string; value: string; done: number }>();
  if (!row) return;
  const found = read(row.value, chainId, row.key);
  const gone = await db.prepare(
    `SELECT 1 AS gone FROM karaoke_state WHERE key=${songChangeKey("?", "?")} AND json_type(value,'$.withdrawnAt') IS NOT NULL`,
  ).bind(communityId, found.postId).first();
  if (gone) return;
  if (!row.done) await count(db, deployment, found, now);
  return await launchLeaderboard(db, authority.config, async () => { throw new Error("read_only_leaderboard"); })
    .earned({ activity, id: hashJson({ activity, sourceId }) as Hex }, learner, Math.floor(now() / 1000)) ?? undefined;
}

const none = { kind: "none" } as const;

export async function lessonStreak(
  db: D1Database, deployment: Web2CommunityDeploymentProfile, source: LaunchSource,
  learner: Address, lessonId: string, now = Date.now,
) {
  const day = await resultStreak(db, deployment, {
    activity: "study", sourceId: lessonId, prefix: STUDY_V5_REWARD_RESULT_PREFIX, id: "lessonId",
    read: (value, chainId, key) => study(value, source, chainId, key),
  }, learner, now);
  return day ? { kind: "earned" as const, lessonId, ...day } : none;
}

export async function takeStreak(
  db: D1Database, deployment: Web2CommunityDeploymentProfile, source: LaunchSource,
  learner: Address, ticketId: Hex, now = Date.now,
) {
  const day = await resultStreak(db, deployment, {
    activity: "karaoke", sourceId: ticketId, prefix: karaokePrefix, id: "result.body.ticketId",
    read: (value, chainId, key) => karaoke(db, value, source, chainId, key),
  }, learner, now);
  return day ? { kind: "earned" as const, ticketId, ...day } : none;
}
