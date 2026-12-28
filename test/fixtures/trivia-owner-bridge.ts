// Disposable app only. The browser does not provide either the account or
// the controller and cannot choose the journal, installation or lease.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { accountSession, authenticatedWrite, isMemberAction, type AccountSession } from "../../packages/community/accounts.ts";
import { equalTokens } from "../../packages/community/token-comparison.ts";
import { isBlocked } from "../../packages/community/blocks.ts";
import { CommunityError, hashJson, hashText } from "../../packages/community/common.ts";
import { publicationRevision } from "../../services/trivia-publication-revision.ts";
import { reply, song } from "./trivia-manual.ts";
import { ownerPorts } from "./trivia-owner-ports.ts";
import { orderFixture } from "./trivia-publication-order.ts";
import { privateFixture } from "./trivia-private-host.ts";

export async function ownerBridge(t: TestContext) {
  const app = await orderFixture(t, "artist");
  const { db, origin, community: communityId, id } = app;
  const context = { communityId, origin };
  const server = await privateFixture(t, true, communityId);
  const { installation } = server;
  await server.host().close();

  // Only a successful safe-block read can advance authority. During a
  // transfer the fixture's in-memory proposal can precede acceptance.
  let directory = await app.liveConfiguration();
  let controllerRevision = await app.controllerRevision(directory);
  let unavailable = false;
  function agrees(config: typeof directory) {
    const { directoryProfile: profile, posts } = app.deployment;
    const { configurationRevision: version } = config;
    // The proposed configuration and the cache can only veto, never grant.
    return config.schema === "pirate.community-config/4" && config.communityId === communityId &&
      config.app.origin === origin && config.chainId === profile.chainId && config.directory === profile.directory &&
      config.communityKey === profile.communityKey && config.installationId === profile.installationId &&
      config.postsContract === posts.address && hashJson(config) === hashJson(app.configuration()) &&
      !app.reader().prepare(`SELECT 1 FROM public_configurations WHERE community_id=?
        AND (revision>? OR (revision=? AND manifest_sha256<>?)) LIMIT 1`)
        .get(communityId, version, version, hashJson(config));
  }
  async function refresh() {
    if (unavailable) throw Error("Directory unavailable");
    const next = await app.liveConfiguration();
    if (!agrees(next) || next.configurationRevision < directory.configurationRevision ||
      (next.configurationRevision === directory.configurationRevision && hashJson(next) !== hashJson(directory))) {
      throw Error("Outdated Directory response");
    }
    const revision = await app.controllerRevision(next);
    if (revision < controllerRevision) throw Error("Outdated Directory response");
    // Both change together. No await may separate them.
    directory = next;
    controllerRevision = revision;
  }
  const { lease } = installation.connections;
  installation.connections.lease = { ...lease, async assertHeld() {
    await lease.assertHeld();
    await refresh(); // also covers the last checkpoint in a wake without an HTTP request
  } };

  type Grant = { session: AccountSession; version: number; write: boolean; cookie: string };
  const grants = new WeakMap<Request, Grant>();
  function owner() {
    if (!agrees(directory)) return;
    const account = app.reader().prepare(`SELECT a.account_id AS id
      FROM community_accounts a JOIN credential_bindings b ON b.account_id=a.account_id
      JOIN application_identity i ON i.id=1 AND i.community_id=? AND i.community_origin=?
      WHERE b.namespace='moss' AND b.network=6343 AND b.subject=? AND NOT ${isBlocked("a.account_id")}`)
      .get(communityId, origin, directory.controller.toLowerCase());
    if (typeof account?.id === "string") return account.id;
  }
  function active(request: Request, write: boolean) {
    if (isMemberAction(request)) return;
    const grant = grants.get(request);
    if (!grant || grant.write !== write || grant.version !== directory.configurationRevision) return;
    const s = grant.session;
    const from = request.headers.get("origin"), site = request.headers.get("sec-fetch-site");
    if (hashText(request.headers.get("cookie") ?? "") !== grant.cookie ||
        (site !== null && site !== "same-origin") || (from !== origin && (write || from !== null)) ||
        (write && !equalTokens(request.headers.get("x-csrf-token") ?? "", s.csrf_token))) return;
    const exact = app.reader().prepare(`SELECT 1 FROM community_sessions s
      JOIN credential_bindings b ON b.binding_id=s.binding_id AND b.account_id=s.account_id
      JOIN community_accounts a ON a.account_id=s.account_id
      WHERE s.session_hash=? AND s.account_id=? AND s.binding_id=? AND s.csrf_token=?
      AND s.community_id=? AND s.community_origin=? AND s.expires_at>? AND a.author_id=?
      AND b.namespace='moss' AND b.network=6343 AND b.subject=? AND NOT ${isBlocked("s.account_id")}`)
      .get(s.session_hash, s.account_id, s.binding_id, s.csrf_token, communityId, origin,
        Date.now(), s.author_id, directory.controller.toLowerCase());
    return exact && owner() === s.account_id ? s.account_id : undefined;
  }
  function publication(post: string) {
    if (post !== id || !agrees(directory)) return;
    return app.read({ ...app.tip(), current: directory });
  }
  installation.origin = origin;
  installation.authenticate = active;
  installation.owner = owner;
  installation.controllerRevision = () => agrees(directory) ? controllerRevision : undefined;
  installation.publication = publication;
  const { send } = installation.simulation.provider;
  installation.simulation.provider.send = async request => {
    if (new URL(request.url).pathname !== "/songs/41") return send(request);
    server.f.requests.push(request.url);
    return reply({ song: { ...song, title: "Actual Web2 first song" } });
  };
  let quotes = 0, wakes = 0;
  const quote = installation.quote;
  installation.quote = pair => { quotes++; return quote(pair); };
  await server.reopen();

  const connections = "/private/trivia-connections/";
  const denied = () => Response.json({}, { status: 403, headers: { "cache-control": "no-store" } });
  async function handle(request: Request, beforeReply?: () => Promise<void>) {
    const cookie = request.headers.get("cookie");
    if (isMemberAction(request) || !cookie?.trim()) return denied();
    const write = request.method !== "GET";
    const account = () => write ? authenticatedWrite(request, db, context) : accountSession(request, db, context);
    try {
      const session = await account();
      await refresh();
      if (isMemberAction(request)) return denied();
      const current = await account();
      if (session.session_hash !== current.session_hash || session.account_id !== current.account_id ||
        session.binding_id !== current.binding_id || current.wallet.toLowerCase() !== directory.controller.toLowerCase()) return denied();
      grants.set(request, { session, write, cookie: hashText(cookie), version: directory.configurationRevision });
      // The connections belong to the community, not to a song.
      const settings = new URL(request.url).pathname.startsWith(connections);
      const revision = () => settings ? "" : publicationRevision(communityId, id, publication(id)).postRevision;
      let expected: string;
      try { expected = revision(); } catch { return denied(); }
      const response = await server.host().handle(request);
      await beforeReply?.();
      await refresh();
      await account();
      if (!active(request, write)) return denied();
      try { if (expected !== revision()) return denied(); } catch { return denied(); }
      return response;
    } catch (error) {
      if (error instanceof CommunityError && [401, 403].includes(error.status)) return denied();
      return Response.json({ state: "unconfirmed" }, { status: 503, headers: { "cache-control": "no-store" } });
    } finally { grants.delete(request); }
  }
  function request(caller: typeof app.controller, body?: object, extra = {}, path = "/private/trivia/" + id) {
    return new Request(origin + path, {
      method: body ? "POST" : "GET", body: body && JSON.stringify(body),
      headers: { origin, cookie: caller.cookie, "x-csrf-token": caller.session.csrf, "content-type": "application/json", ...extra },
    });
  }
  async function dispatch(request: Request, beforeReply?: () => Promise<void>) {
    const response = await handle(request, beforeReply);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const text = await response.text();
    assert.doesNotMatch(text, /genius\.com|simulated-input|private-field-marker|mossAddress|binding_id|session_hash/);
    return { status: response.status, ...JSON.parse(text) };
  }
  function read(caller: typeof app.controller, body?: object, extra = {}, beforeReply?: () => Promise<void>) {
    return dispatch(request(caller, body, extra), beforeReply);
  }
  function connect(caller: typeof app.controller, kind: "genius" | "openrouter", body?: object, extra = {}, beforeReply?: () => Promise<void>) {
    return dispatch(request(caller, body, extra, connections + kind), beforeReply);
  }
  // Types both keys as this caller, each on a page of its own.
  async function enterKeys(caller: typeof app.controller) {
    for (const kind of ["genius", "openrouter"] as const) {
      const page = randomBytes(16).toString("hex");
      const { generation } = await connect(caller, kind);
      const { checkId } = await connect(caller, kind, { op: "check", page, generation, secret: "simulated-input" });
      const result = await connect(caller, kind, { op: "save", page, generation, checkId, requestId: randomBytes(16).toString("hex"),
        ...(kind === "genius" ? {} : { model: "simulator", dailyCents: 100, maxCents: 72 }) });
      assert.equal(result.state, "connection-saved");
    }
  }
  const ports = (caller: typeof app.controller) => ownerPorts((kind, body) => connect(caller, kind, body));
  function effects() {
    const { jobs, cents } = server.ledger();
    assert(typeof jobs === "number" && typeof cents === "number");
    return { jobs, cents, calls: server.state.calls, sends: server.f.requests.length };
  }
  function snapshot() {
    const file = join(installation.connections.root, "community-trivia", "jobs.db");
    const store = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = ["trivia_posts", "trivia_intents", "trivia_jobs"].map(table =>
        store.prepare("SELECT * FROM " + table + " ORDER BY rowid").all());
      const visible = store.prepare(`SELECT json_extract(snapshot,'$.quiz') AS quiz
        FROM trivia_posts WHERE active=1 AND community=? AND post=?`).get(communityId, id)?.quiz;
      const quiz = typeof visible === "string" ? hashText(visible) : undefined;
      return { quiz, rows: hashText(JSON.stringify(rows)), effects: effects(), settings: server.state.reads, quotes, wakes };
    } finally { store.close(); }
  }
  return {
    app, server, request, dispatch, read, connect, enterKeys, ports, effects, snapshot, url: server.f.link,
    offline(value: boolean) { unavailable = value; },
    async restart() { await server.host().close(); app.reopen(); await server.reopen(); },
    async wake() { wakes++; await refresh(); return server.host().wake(); },
  };
}
