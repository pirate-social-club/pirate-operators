// How adopting an uncertain catalog upload could go wrong:
//  1. an empty or failed listing is read as proof that nothing was stored
//  2. a file that is not provably this recording is adopted
//  3. the readback itself changes the catalog, or adds a charge
//  4. an adopted recording is trusted before the service has heard it
//  5. a worker, another operator or a changed file moves between review and write
//  6. a rejected verification is repeated at a new charge
//  7. a repeated command or a late provider reply changes the outcome
//  8. nothing records who adopted it, when and on what evidence
import assert from "node:assert/strict";
import test from "node:test";
import { acrCatalog } from "../packages/recognition/catalog-provider.ts";
import { adoptCatalogFile, readbackCatalog } from "../packages/recognition/catalog-adoption.ts";
import { inspectRecognition } from "../packages/recognition/operator-recovery.ts";
import { drive } from "./recognition-reservation-helpers.ts";
import { html, minutes, stallFixture, type StallFixture } from "./recognition-stall-fixture.ts";

type Row = Record<string, unknown>;
/** Stores the uploaded file as the provider would, then answers as told. */
const lands = (s: StallFixture, reply: () => Response, change: (row: Row) => void = () => {}) => async (request: Request) => {
  const form = await request.formData(), title = String(form.get("title")),
    row: Row = { id: 71, bucket_id: 123, title, acr_id: "custom-71", state: 1, user_defined: JSON.parse(String(form.get("user_defined"))) };
  change(row);
  s.f.files.set(title, row);
  return reply();
};
/** The operator's own read of the provider listing, with every request recorded. */
function operator(s: StallFixture, listing?: () => Response | Promise<Response>) {
  const requests: string[] = [];
  const catalog = acrCatalog({ namespace: s.f.profile.namespace, origin: s.f.binding.catalogOrigin, bucketId: s.f.binding.bucketId, token: "explicit-operator-token",
    received: async () => {}, transport: { async request(request) {
      requests.push(request.method);
      if (listing) return listing();
      const title = new URL(request.url).searchParams.get("search");
      return Response.json({ data: [...s.f.files.values()].filter(f => f.title === title), next_page_url: null });
    } } });
  const ns = s.f.profile.namespace;
  return { requests, read: () => readbackCatalog(s.f.db, ns, catalog, s.now()),
    adopt: (seen: { reservationId: string; evidenceSha256: string }, db = s.f.db) => adoptCatalogFile(db, ns, catalog, seen, s.now()) };
}
const adoptable = async (op: ReturnType<typeof operator>) => {
  const seen = await op.read();
  assert.ok(seen.status === "adoptable", JSON.stringify(seen));
  return seen;
};
const all = async (s: StallFixture) => ({ ...await s.saved(), audit: await s.read("gate_events") });
const unchanged = async (s: StallFixture, work: () => Promise<unknown>, code: string) => {
  const before = await all(s);
  await assert.rejects(work, { code });
  assert.deepEqual(await all(s), before);
};
const stuck = async (s: StallFixture) => {
  const song = await s.song();
  await drive(s.f, song.jobId, 0, 3);
  s.clock.offset += minutes(11);
  const seen = await inspectRecognition(s.f.db, s.f.profile.namespace, s.now());
  assert.ok(seen.status === "blocked" && seen.reason === "catalog_effect_uncertain", JSON.stringify(seen));
  return song;
};

test("a stored upload whose answer was a conflict is adopted, heard by the service, and published without a second upload", { timeout: 180_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    s.upload.push(lands(s, () => html(409)));
    const song = await stuck(s), other = await s.song(1, "distinct"), op = operator(s);
    await s.f.runShared(other.id);
    const seen = await adoptable(op), charges = await s.read("quota_charges"), sent = { ...s.sent };
    assert.equal(seen.reservationId, song.id);
    assert.ok(!JSON.stringify(seen).includes("custom-71"), "the review names no provider identifier");
    const result = await op.adopt(seen);
    assert.deepEqual([result.alreadyAdopted, result.recordedAt <= s.now()], [false, true]);
    assert.deepEqual(op.requests, ["GET", "GET"]);
    assert.deepEqual([await s.read("quota_charges"), s.sent], [charges, sent], "adopting charges and sends nothing");
    const recording = (await s.read("recordings"))[0]!;
    assert.deepEqual([recording.state, recording.provider_file_id, recording.provider_match_id], ["processing", "71", "custom-71"], "not ready until it is heard");
    assert.equal(await s.gate(), song.id);
    const audit = (await s.read("gate_events")).filter(e => e.kind === "adopted");
    assert.deepEqual(audit.map(e => [e.holder, e.reason, e.actor_role, e.evidence_sha256, e.created_at]),
      [[song.id, "failed", "operator", seen.evidenceSha256, result.recordedAt]]);
    // The same command after a lost reply reads nothing and changes nothing.
    const after = await all(s), again = await op.adopt(seen);
    assert.deepEqual([again, await all(s), op.requests.length], [{ ...result, alreadyAdopted: true }, after, 2]);
    s.hear("custom-71");
    assert.equal((await drive(s.f, song.jobId, 0)).phase, "published");
    assert.equal((await drive(s.f, other.jobId, 1)).phase, "published");
    assert.deepEqual([s.sent.uploads, s.sent.deletes], [2, 0], "one upload for each song");
  } finally { await s.f.dispose(); }
});

test("an adopted file the service cannot confirm by sound never becomes ready", { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    s.upload.push(lands(s, () => html(409)));
    const song = await stuck(s), op = operator(s);
    await op.adopt(await adoptable(op));
    s.hear("custom-of-another-song");
    // Changed: the rejection is final, so the service ends the song and removes
    // the file, where it used to keep the gate for an operator.
    assert.equal((await drive(s.f, song.jobId, 0, 6)).phase, "failed");
    assert.deepEqual([(await s.read("recordings"))[0]!.state, await s.gate(), s.sent.deletes], ["deleted", null, 1]);
    // Past the waiting time, so only the rejection itself can refuse this.
    s.clock.offset += minutes(11);
    const reads = op.requests.length;
    await unchanged(s, op.read, "recognition_adoption_not_applicable");
    assert.equal(op.requests.length, reads, "a definite rejection is not asked about again");
  } finally { await s.f.dispose(); }
});

const file = (change: (row: Row) => void) => (s: StallFixture) => () => { const row = structuredClone([...s.f.files.values()][0]!); change(row); return Response.json({ data: [row] }); };
for (const [name, listing, finding] of [
  ["no file", () => () => Response.json({ data: [] }), "absent"],
  ["a file with a similar title only", file(r => { r.title += "0"; }), "absent"],
  ["two files with the title", s => () => Response.json({ data: [...s.f.files.values(), ...s.f.files.values()] }), "ambiguous"],
  ["a further page", s => () => Response.json({ data: [...s.f.files.values()], next_page_url: "https://api-v2.acrcloud.com/next" }), "ambiguous"],
  ["a file still processing", file(r => { r.state = 0; }), "processing"],
  ["a file the provider failed to process", file(r => { r.state = -1; }), "provider_failed"],
  ["another recording's marker", file(r => { (r.user_defined as Row).recording_id = `0x${"1".repeat(64)}`; }), "mismatched"],
  ["other audio", file(r => { (r.user_defined as Row).audio_sha256 = `0x${"1".repeat(64)}`; }), "mismatched"],
  ["another bucket", file(r => { r.bucket_id = 124; }), "mismatched"],
  ["another installation's marker", file(r => { (r.user_defined as Row).namespace = `0x${"1".repeat(64)}`; }), "mismatched"],
  ["no marker", file(r => { delete r.user_defined; }), "mismatched"],
  ["an unknown processing state", file(r => { r.state = 7; }), "mismatched"],
  ["a refused credential", () => () => Response.json({ data: [] }, { status: 401 }), "unavailable"],
  ["a missing bucket", () => () => Response.json({ data: [] }, { status: 404 }), "unavailable"],
  ["a rate limit", () => () => html(429), "unavailable"],
  ["a web page", () => () => html(200), "unavailable"],
  ["a listing without rows", () => () => Response.json({ data: null }), "unavailable"],
  ["no answer", () => () => { throw Error("simulated lost listing"); }, "unavailable"],
] as Array<[string, (s: StallFixture) => () => Response, string]>) test(`a readback showing ${name} changes nothing`, { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    s.upload.push(lands(s, () => html(409)));
    const song = await stuck(s), good = await adoptable(operator(s)), op = operator(s, listing(s)), before = await all(s);
    const seen = await op.read();
    assert.deepEqual([seen.status, seen.status === "held" && seen.finding, seen.reservationId], ["held", finding, song.id]);
    await unchanged(s, () => op.adopt(good), "recognition_adoption_evidence_changed");
    assert.deepEqual([await all(s), await s.gate()], [before, song.id]);
    assert.deepEqual(op.requests, ["GET", "GET"]);
  } finally { await s.f.dispose(); }
});

test("adoption loses to anything that moved after the review", { timeout: 120_000 }, async () => {
  const s = await stallFixture();
  try {
    s.upload.push(lands(s, () => html(409)));
    const song = await stuck(s), op = operator(s), seen = await adoptable(op);
    await unchanged(s, () => op.adopt({ ...seen, evidenceSha256: `0x${"1".repeat(64)}` }), "recognition_adoption_evidence_changed");
    await unchanged(s, () => op.adopt({ ...seen, reservationId: `0x${"1".repeat(64)}` }), "recognition_adoption_evidence_changed");
    const row = [...s.f.files.values()][0]!;
    row.id = 72;
    await unchanged(s, () => op.adopt(seen), "recognition_adoption_evidence_changed");
    row.id = 71;
    // A worker claims the recording between the readback and the write.
    const claim = (lease: number) => s.f.db.prepare("UPDATE shared_recognition_recordings SET claim_token='worker',lease_until=?").bind(lease).run();
    const raced = new Proxy(s.f.db, { get(target, key) {
      if (key === "batch") return async (list: D1PreparedStatement[]) => { await claim(s.now() + minutes(1)); return target.batch(list); };
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    } });
    await assert.rejects(op.adopt(seen, raced), { code: "recognition_adoption_evidence_changed" });
    assert.equal((await s.read("recordings"))[0]!.state, "failed");
    await claim(0);
    const results = await Promise.all([op.adopt(seen), op.adopt(seen)]);
    assert.equal(results[0]!.recordedAt, results[1]!.recordedAt);
    assert.equal((await s.read("gate_events")).filter(e => e.kind === "adopted").length, 1);
    assert.equal(await s.gate(), song.id);
  } finally { await s.f.dispose(); }
});

test("a verification with no answer is asked again under its first charge once the file is confirmed, and its late reply changes nothing", { timeout: 120_000 }, async () => {
  const s = await stallFixture();
  try {
    let reply!: (response: Response) => void, arrived!: () => void;
    const inFlight = new Promise<void>(done => { arrived = done; });
    s.identify.push(Response.json({ status: { code: 1001 } }), () => new Promise<Response>(done => { reply = done; arrived(); }));
    const song = await s.song();
    await s.f.runShared(song.id);
    const id = String((await s.read("recordings"))[0]!.recording_id);
    await s.f.runRecording(id);
    const worker = s.f.runRecording(id);
    await Promise.race([inFlight, worker]);
    const op = operator(s);
    await unchanged(s, op.read, "recognition_adoption_not_applicable");
    s.clock.offset += minutes(11);
    const paid = async () => (await s.read("quota_charges")).length, charges = await paid();
    await op.adopt(await adoptable(op));
    const adopted = await s.saved();
    reply(Response.json({ status: { code: 1001 } }));
    await worker;
    assert.deepEqual(await s.saved(), adopted);
    s.hear(String((await s.read("recordings"))[0]!.provider_match_id));
    await s.f.runRecording(id);
    assert.equal((await s.read("recordings"))[0]!.state, "ready");
    // The run's own catalog lookup is charged once in each scope, as every run is.
    assert.equal(await paid(), charges + 2);
    assert.deepEqual([s.sent.uploads, s.sent.identifies], [1, 3]);
    await s.f.runShared(song.id);
    assert.equal(await s.gate(), null);
  } finally { await s.f.dispose(); }
});

test("a readback is refused unless an uncertain catalog effect holds the gate", { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    const op = operator(s);
    await unchanged(s, op.read, "recognition_adoption_not_applicable");
    // Changed: a 503 or code 2004 no longer keeps a song at the gate; HTTP 403 still does.
    s.identify.push(Response.json({ status: { code: 2004 } }, { status: 403 }));
    const song = await s.song();
    await s.f.runShared(song.id);
    s.clock.offset += minutes(120);
    await unchanged(s, op.read, "recognition_adoption_not_applicable");
    assert.deepEqual(op.requests, []);
  } finally { await s.f.dispose(); }
});
