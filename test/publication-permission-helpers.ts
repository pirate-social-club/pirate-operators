// Brings a song into the states of an ended or renewed permission to post.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { hashJson } from "../packages/community/common.ts";
import { loadJob as storedJob, type PublicationJob } from "../packages/community/publication-store.ts";
import { ownerGrantDigest, validateOwnerGrant } from "../packages/release/owner-grant.ts";
import { ownerController } from "./fixtures/recognition-community.ts";
import { reservationFixture } from "./recognition-reservation-fixture.ts";
import { submit } from "./recognition-reservation-helpers.ts";

/** Every service on this path follows this process's clock, also when it moves. */
export const permissionFixture = (options: Parameters<typeof reservationFixture>[0] = {}) =>
  reservationFixture({ ...options, serviceNow: () => Date.now(), clientNow: () => Date.now() });
export type Fixture = Awaited<ReturnType<typeof reservationFixture>>;

export const loadJob = async (db: D1Database, id: string) =>
  await storedJob(db, id) as PublicationJob & { error_code: string | null };

export async function round(f: Fixture, jobId: string) {
  const app = f.apps[0]!;
  await f.recoverShared();
  for (let n = 0; n < 6 && f.wakes.length; n++) await f.deliverShared();
  app.f.posts.mine();
  await app.deliver(jobId);
  return loadJob(app.f.community.db, jobId);
}

/** A refused step keeps its lease until the lease runs out, so a stopped clock
 * would let only the first attempt through. */
export async function laterRound(t: TestContext, f: Fixture, jobId: string) {
  const { lease_until } = await loadJob(f.apps[0]!.f.community.db, jobId);
  t.mock.timers.tick(Math.max(60_000, lease_until - Date.now() + 1));
  return round(f, jobId);
}

export async function songAt(f: Fixture, step: string) {
  const { jobId } = await submit(f), db = f.apps[0]!.f.community.db;
  let job = await loadJob(db, jobId);
  for (let i = 0; i < 30 && job.phase !== step; i++) job = await round(f, jobId);
  assert.equal(job.phase, step, "the song reaches the step before its permission ends");
  return jobId;
}

export async function operations(f: Fixture, jobId: string) {
  return (await f.apps[0]!.f.community.db
    .prepare("SELECT step,status,prepared_json FROM external_operations WHERE job_id=? ORDER BY step")
    .bind(jobId).all<{ step: string; status: string; prepared_json: string | null }>()).results;
}

/** Every clock on this path is this process's own. None reads the database's. */
export function endPermission(t: TestContext, f: Fixture) {
  t.mock.timers.enable({ apis: ["Date"], now: (f.apps[0]!.f.grant.expiresAt + 60) * 1000 });
}

/** The same owner, configuration and publisher under the following window. */
export async function renewPermission(
  f: Fixture,
  { validFrom = f.apps[0]!.f.grant.expiresAt, maximumTotalFee }: { validFrom?: number; maximumTotalFee?: string } = {},
) {
  const { ports, canonicalPorts, grant, ownerAuthorization } = f.apps[0]!.f;
  const window = { validFrom, expiresAt: grant.expiresAt + 3600 };
  const draft = { ...grant, ...window };
  const next = validateOwnerGrant({ ...draft, sha256: ownerGrantDigest(draft) });
  const authorization = { ...ownerAuthorization.authorization, ...window };
  const signed = {
    authorization,
    signature: await ownerController.signMessage({ message: { raw: hashJson(authorization) as `0x${string}` } }),
  };
  Object.assign(ports.release, { ownerGrant: next, grantHash: next.sha256 });
  Object.assign(ports.posting, { ownerGrant: next, bounds: {
    ...ports.posting.bounds,
    ...(maximumTotalFee ? { maximumTotalFee } : {}),
    period: `owner-${next.validFrom}-${next.expiresAt}`,
    expiresAt: next.expiresAt,
  } });
  Object.assign(ports, { ownerAuthorization: signed });
  Object.assign(ports.catalog!, { ownerAuthorization: async () => signed });
  Object.assign(canonicalPorts, { ownerAuthorization: async () => signed });
  // The managed service, the pin service, the shared catalogue and the settings
  // the scheduler reads follow the same renewal.
  Object.assign(f.apps[0]!.f.managed.config, { ownerGrant: next });
  Object.assign(f.apps[0]!.f.ownerService, { ownerGrant: next });
  Object.assign(f.apps[0]!.env, { OWNER_GRANT_JSON: JSON.stringify(next), OWNER_AUTHORIZATION_JSON: JSON.stringify(signed) });
  f.grants.set(f.apps[0]!.f.configuration.communityId, next);
}

/** Uploads of this song are lost on the way there, or only their answers are. */
export function losePins(f: Fixture, lost: "request" | "answer") {
  const { client } = f.apps[0]!.f.ports.release, transport = client.transport!;
  const state = { losing: true, uploads: 0 };
  client.transport = async (request) => {
    if (new URL(request.url).pathname !== "/v1/owner-releases/pin") return transport(request);
    state.uploads++;
    if (!state.losing) return transport(request);
    if (lost === "answer") await transport(request);
    throw new Error("connection lost");
  };
  return state;
}

export async function openUpload(f: Fixture, jobId: string) {
  const job = await round(f, jobId), pin = (await operations(f, jobId)).find((row) => row.step === "pin_audio");
  assert.deepEqual([job.phase, pin?.status], ["uncertain", "uncertain"], "its upload is open");
}

export const waitingStates = [
  ["publication_permission_ended", "pin_audio"],
  ["publication_permission_ended", "uncertain"],
  ["publication_upload_unclear", "pin_audio"],
  ["publication_upload_unclear", "uncertain"],
] as const;
/** A song that really waits in this state, its signed-in author and the server's
 * own answer. Needs `permissionFixture()`. Stops this process's clock after the end, so the caller calls
 * `t.mock.timers.reset()` before it disposes of the fixture. */
export async function waitingSong(t: TestContext, f: Fixture, [code, phase]: (typeof waitingStates)[number]) {
  const app = f.apps[0]!, db = app.f.community.db;
  let jobId: string;
  if (code === "publication_upload_unclear" || phase === "uncertain") {
    jobId = await songAt(f, "pin_audio");
    losePins(f, "request");
    await openUpload(f, jobId);
    endPermission(t, f);
    // Seen while the permission is ended, it waits at its step; otherwise it is
    // still uncertain when the renewal comes.
    for (let i = 0; i < 4 && phase === "pin_audio" && (await loadJob(db, jobId)).phase !== phase; i++)
      await laterRound(t, f, jobId);
    await renewPermission(f);
    if (code === "publication_permission_ended") {
      // Its upload is still unclear when the renewed permission ends as well.
      assert.equal((await laterRound(t, f, jobId)).error_code, "publication_upload_unclear");
      t.mock.timers.tick(3700_000);
    }
  } else {
    jobId = await songAt(f, phase);
    endPermission(t, f);
  }
  const job = await laterRound(t, f, jobId);
  assert.deepEqual([job.phase, job.error_code], [phase, code], "the wanted state");
  const author = await app.signIn(), response = await app.call(`/api/jobs/${jobId}`, { headers: { cookie: author.cookie } });
  assert.equal(response.status, 200, await response.clone().text());
  return { jobId, submissionId: job.submission_id, author, answer: await response.json() as Record<string, unknown> };
}
