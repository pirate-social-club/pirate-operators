import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { acquireOperation, processIdentity } from "../../deploy/linux/backend-state.ts";
import { openPrivateTrivia, type PrivateInstallation } from "../../deploy/linux/trivia-private.ts";
import { hashJson } from "../../packages/community/common.ts";
import { preparePin } from "../../packages/community/ipfs.ts";
import { UNREGISTERED_OWNER_POLICY_HASH, UNREGISTERED_OWNER_POLICY_VERSION } from "../../packages/community/owner-policy.ts";
import { validatePost } from "../../packages/community/post-manifest.ts";
import { triviaFixture } from "./trivia-manual.ts";
import { ownerPorts } from "./trivia-owner-ports.ts";

const origin = "https://fixture.invalid";
const owner = "operator";
const model = "simulator";

export async function privateFixture(t: TestContext, connected = true, community: string = hashJson("fixture")) {
  const root = await mkdtemp(join(tmpdir(), "private-trivia-"));
  const file = join(root, "community-trivia", "jobs.db");
  const key = randomBytes(32);
  let opened: Awaited<ReturnType<typeof openPrivateTrivia>>;
  t.after(async () => {
    await opened?.close();
    key.fill(0);
    await rm(root, { recursive: true, force: true });
  });
  const installationId = "4".repeat(64);
  const lease = await acquireOperation(root, "simulation", installationId, {}, (await processIdentity(process.pid))!.pidNamespace);
  const f = triviaFixture();
  const audio = await preparePin(new TextEncoder().encode("simulation"), "audio/mpeg");
  const profile = { chainId: 31337, communityId: community, postsContract: "0x" + "1".repeat(40), configurationRevision: 1 };
  const state = {
    owner, controllerRevision: 1n, checks: 0, held: true, channel: true, reads: 0, emptyTransaction: false, active: true, visible: true, ordinal: 1, title: f.host.post.title, proof: true, credit: 500,
    quarantined: false, invalidHash: false, priorDay: false, expires: Date.UTC(2026, 11, 27, 1), input: 8000, now: Date.UTC(2026, 11, 27), custody: true, verified: true, fail: false, calls: 0,
  };
  let pause: (() => Promise<void>) | undefined;
  const installation: PrivateInstallation = {
    community, origin,
    connections: {
      root, installationId, lease: { ...lease, async assertHeld() {
        if (!state.held) throw Error("lease unavailable");
        await lease.assertHeld();
      } }, keyRef: "community-trivia", keyGeneration: 1,
      channel: {
        async withKey<T>(_ref: string, _generation: number, use: (bytes: Uint8Array) => Promise<T>) {
          state.reads++;
          if (!state.channel) throw Error("channel unavailable");
          const waiting = pause;
          pause = undefined;
          if (waiting) await waiting();
          return use(key);
        },
      },
      verifyToken: async () => { state.checks++; return "ok"; },
      verifyKey: async () => {
        state.checks++;
        return { balanceCents: 500, allowanceCents: 500,
          models: [{ id: model, name: "Simulated", maxCents: 72, questionCents: 22 }] };
      },
    },
    owner: () => state.owner,
    controllerRevision: () => state.controllerRevision,
    authenticate: (request, write) => state.active && (!write || request.headers.get("x-fixture-action") === "yes")
      ? request.headers.get("x-fixture-principal") ?? undefined : undefined,
    publication: id => {
      if (!["post", "second", "third"].some(value => hashJson(value) === id)) return;
      const submissionId = "submission-" + id, author = hashJson("poster");
      const identity = { community, submissionId, postId: id };
      const input = { audioBytes: audio.byteLength, audioSha256: audio.sha256, title: f.host.post.title };
      const manifest = validatePost({
        ...profile, postId: id, authorId: author, schema: "pirate.community-post/3", kind: "song", revision: 1,
        publishedAt: 1, title: input.title, language: "und", rating: "general", media: [{ ...audio, role: "audio" }],
        admission: { policyVersion: UNREGISTERED_OWNER_POLICY_VERSION, policySha256: UNREGISTERED_OWNER_POLICY_HASH,
          decision: "publish", rating: "general", coverDisplayed: false, evidenceSha256: hashJson("publication"),
          automatedContent: "deferred", declarationSource: "operator_declared" },
        registration: { status: "absent", reason: "deferred_for_launch" },
      });
      const manifestDigest = hashJson(manifest);
      return {
        accepted: { ...identity, author, input, profile, uploadState: "sealed",
          requestHash: state.invalidHash ? hashJson(input) : hashJson({ input, profile }) },
        job: { ...identity, id: "publication:" + submissionId, author, inputHash: hashJson({ submissionId }), phase: "published", manifestDigest },
        manifest,
        receipt: { ...identity, manifestDigest: state.proof ? manifestDigest : hashJson("another"), transaction: state.emptyTransaction ? "0x" + "0".repeat(64) : hashJson(id), final: true },
        current: { community, postId: id, visible: state.visible, withdrawn: false, quarantined: state.quarantined, title: state.title, artist: f.host.post.artist, ordinal: state.ordinal,
          eventId: hashJson([id, state.ordinal]).slice(2, 34) },
      };
    },
    now: () => state.now,
    quote: pair => state.custody ? {
      ...pair, model: state.verified ? model : "missing", inputNanoUsd: state.input, outputNanoUsd: 40000,
      day: Math.floor(state.now / 86_400_000) - Number(state.priorDay), creditCeiling: state.credit, expires: state.expires,
    } : undefined,
    simulation: {
      provider: f.host.provider,
      async complete(request) {
        assert.equal(request.model, model);
        state.calls++;
        if (state.fail) throw Error("lost simulated reply");
        return f.host.complete(request);
      },
    },
  };
  async function reopen() {
    await opened?.close();
    opened = await openPrivateTrivia(installation);
    assert.ok(opened);
    return opened;
  }
  await reopen();
  const headers = { origin, "content-type": "application/json", "x-fixture-action": "yes", "x-fixture-principal": owner };
  const path = origin + "/private/trivia/";
  async function connect(kind: "genius" | "openrouter", body?: object, extra = {}) {
    const response = await opened!.handle(new Request(origin + "/private/trivia-connections/" + kind, {
      headers: { ...headers, ...extra }, method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
    }));
    assert.equal(response.headers.get("cache-control"), "no-store");
    const content = await response.text();
    assert.doesNotMatch(content, /simulated-input|ciphertext|operator|successor|controller/);
    return { status: response.status, ...JSON.parse(content) };
  }
  async function save(kind: "genius" | "openrouter", dailyCents = 100, extra = {}) {
    const page = randomBytes(16).toString("hex");
    const { generation } = await connect(kind, undefined, extra);
    const { checkId } = await connect(kind, { op: "check", page, generation, secret: "simulated-input" }, extra);
    const result = await connect(kind, { op: "save", page, generation, checkId, requestId: randomBytes(16).toString("hex"),
      ...(kind === "genius" ? {} : { model, dailyCents, maxCents: 72 }) }, extra);
    assert.equal(result.state, "connection-saved");
    await connect(kind, { op: "close", page }, extra);
  }
  if (connected) { await save("openrouter"); await save("genius"); }
  async function request(body?: object, id = "post", extra = {}) {
    const response = await opened!.handle(new Request(path + (id.startsWith("0x") ? id : hashJson(id)), {
      headers: { ...headers, ...extra }, method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
    }));
    assert.equal(response.headers.get("cache-control"), "no-store");
    const content = await response.text();
    assert.doesNotMatch(content, /simulated-input|private-field-marker|poster|operator|genius\.com|simulator|inputNanoUsd/);
    return { status: response.status, ...JSON.parse(content) };
  }
  // Hands the community over as the Directory does, and returns the new
  // controller's session. Every handover counts, including one back.
  function transfer(to: string) {
    state.owner = to;
    state.controllerRevision++;
    return { "x-fixture-principal": to };
  }
  const prepare = async (id = "post", refresh = false, extra = {}) => {
    const { revision } = await request(undefined, id, extra);
    const action = { revision, ...(!refresh ? { url: f.link } : {}) };
    const result = await request({ op: "prepare", ...action }, id, extra);
    assert.equal(result.state, "prepared");
    return { ...action, request: result.request };
  };
  function phase() {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return db.prepare("SELECT phase FROM trivia_jobs LIMIT 1").get()?.phase; }
    finally { db.close(); }
  }
  function ledger() {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare("SELECT count(*) AS jobs,coalesce(sum(amount),0) AS cents FROM trivia_jobs").get()!;
      return { ...row };
    } finally { db.close(); }
  }
  return { installation, state, f, file, transfer, pauseRead(fn: () => Promise<void>) { pause = fn; }, request, connect, ports: ownerPorts(connect), save, ledger, phase, prepare, reopen, host: () => opened! };
}
