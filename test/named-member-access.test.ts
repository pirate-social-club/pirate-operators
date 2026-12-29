import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { Agent, createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { parseSiweMessage } from "viem/siwe";
import { phoneActions } from "../deploy/linux/phone-actions.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { CommunityError, emptyBody } from "../packages/community/common.ts";
import { actionPrefix, memberActionRoutes } from "../packages/community/member-actions.ts";
import { parseWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { communityFetch, type CommunityDependencies, type CommunityEnv } from "../services/community-application.ts";
import { LIVE_ROOM } from "../packages/community/live.ts";
import { liveOrders } from "../services/community-live-evidence.ts";
import { createSwarmLiveTransport, publicationConfiguration } from "../services/community-live-swarm.ts";
import { namedAction } from "../services/named-member.ts";
import { communityRuntime } from "./community-runtime.ts";
import { sharedLeaf } from "./fixtures/shared-ingress.ts";
import { a, h, web2DirectoryFixture } from "./fixtures/web2-directory.ts";

const lease = 12 * 60 * 60 * 1000;
const page = "https://site.eth.limo", other = "https://site.eth";
const client = "/.well-known/pirate-client.json";
const wallet = privateKeyToAccount(generatePrivateKey());
const address = wallet.address;
const json = { "content-type": "application/json" };

async function fixture(t: TestContext, origins?: string[]) {
  const { db, media, dispose } = await communityRuntime({ installed: true });
  t.after(dispose);
  const { config, profile } = await web2DirectoryFixture(1, "", undefined, { chainId: 6343, controller: a("4") });
  const origin = config.app.origin;
  const current = {
    ...config, configurationRevision: 2,
    app: { ...config.app, ...(origins && { memberOrigins: origins }) },
  };
  const deployment = {
    schema: "pirate.community-deployment/2", name: config.app.label, origin,
    planId: "a".repeat(64), postingPeriod: "2026-12", rpcUrl: "https://rpc.example",
    ipfsGateways: ["https://ipfs.example"], managedOrigin: "https://managed.example",
    directoryProfile: web2ProfileDocument(profile),
    posts: { address: config.postsContract, runtimeCodeHash: h("b"), deploymentBlock: "1" },
    freshness: { maxSafeBlockAgeSeconds: "300" },
  };
  const state = { time: Date.now(), slow: false, afterProof: () => {} };
  const live: Partial<CommunityEnv> = {};
  const ports: Partial<CommunityDependencies> = {};
  const enableHost = () => {
    const owner = a("2");
    Object.assign(live, {
      LIVE_HOST_WALLET: address, LIVE_PAID_OWNER: owner,
      LIVE_SWARM_NODE_URL: "https://writer.invalid", LIVE_SWARM_GATEWAY_URL: "https://gateway.invalid",
      LIVE_SWARM_FEED_PRIVATE_KEY: "99".repeat(32),
      COMMUNITY_PIN_SERVICE: { fetch: async () => Response.json({ bytes: LIVE_ROOM, below: 0 }) },
    });
    const writer = createSwarmLiveTransport(db, media, publicationConfiguration(live)!, { recoverOnStart: false });
    ports.releaseRuntime = () => ({ liveTransport: writer }) as ReturnType<NonNullable<CommunityDependencies["releaseRuntime"]>>;
    ports.liveStartAdmission = liveOrders(db, owner, { observe: async () => null, checkLocal: async () => true }, () => state.time).admission;
    ports.liveOrderQuote = async () => ({ chainId: 100, order: h("5"), pricePerBlock: "209528",
      perChunk: String(209528n * 138240n), first: 10, last: 30, observedAtMs: state.time, expiresAtMs: state.time + 600_000 });
  };
  const send = (path: string, init?: RequestInit) => communityFetch(
    new Request(origin + path, init), {
      ...live, DB: db, MEDIA: media, COMMUNITY_NAME: config.app.label, APPLICATION_PROFILE_HASH: h("a"),
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
    } as CommunityEnv, {
      ...ports, now: () => state.time, configuration: async () => current, freshConfiguration: async () => current,
      settledConfiguration: async () => current, onlySlow: () => state.slow,
      verifyLogin: async (...args) => {
        const valid = await verifyLoginOffline(...args);
        state.afterProof();
        return valid;
      },
      creatorHealth: async () => assert.fail("no creator service expected"),
    },
  );
  const named = (action: string, body = {}, token?: string, from = page) =>
    send("/api/named/" + action, {
      method: "POST", headers: { origin: from, ...json, "sec-fetch-site": "cross-site",
        ...(token && { authorization: "Bearer " + token }) },
      body: JSON.stringify({ generation: current.configurationRevision, communityId: current.communityId, ...body }),
    });
  const challenge = async () => {
    const response = await named("challenge", { address });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(response.headers.get("access-control-allow-origin"), page);
    assert.equal(response.headers.get("access-control-allow-credentials"), null);
    assert.equal(response.headers.get("set-cookie"), null);
    const { id, message } = await response.json() as { id: string; message: string };
    const proof = parseSiweMessage(message);
    assert.equal(proof.domain, "site.eth.limo");
    assert.equal(proof.uri, page);
    assert.equal(proof.chainId, 6343);
    assert.equal(proof.address?.toLowerCase(), address.toLowerCase());
    assert.equal(proof.expirationTime!.getTime() - proof.issuedAt!.getTime(), 300_000);
    assert.ok(message.includes(current.communityId) && message.includes(origin));
    assert.match(message, /generation 2/i);
    return { id, signature: await wallet.signMessage({ message }) };
  };
  const login = async () => {
    const proof = await challenge();
    const response = await named("verify", proof);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("access-control-allow-origin"), page);
    const { token } = await response.json() as { token: string };
    assert.ok(/^[0-9a-f]{64}$/.test(token));
    return { token, proof };
  };
  return { db, current, origin, send, named, state, deployment, challenge, login, enableHost };
}

test("without approval the anonymous bootstrap and existing refusal and cookie boundaries remain intact", async t => {
  const { send, current, origin } = await fixture(t);
  const boot = await send(client, { headers: { origin: page } });
  assert.deepEqual(await boot.json(), {
    schema: "pirate.community-client-config/1", communityId: current.communityId, canonicalOrigin: origin,
    apiBase: "/api", protocolVersions: [1], defaultLanguage: "en", supportedLanguages: ["en"], mirrors: [],
  });
  assert.equal(boot.headers.get("access-control-allow-origin"), "*");
  assert.equal(boot.headers.get("set-cookie"), null);
  const snapshot = async (action: string, method: string) => {
    const response = await send("/api/" + action, { method, headers: { origin: page, ...json },
      ...(method === "POST" && { body: JSON.stringify({ address }) }) });
    const headers = new Headers(response.headers);
    headers.delete("server-timing");
    return [response.status, Object.fromEntries(headers), await response.text()];
  };
  for (const method of ["POST", "OPTIONS"]) {
    const original = await snapshot("auth/challenge", method);
    assert.equal(original[0], method === "POST" ? 403 : 405);
    for (const action of ["challenge", "verify", "session", "logout"])
      assert.deepEqual(await snapshot("named/" + action, method), original);
  }
  const post = (path: string, body: object, headers = {}) => send("/api/" + path, {
    method: "POST", body: JSON.stringify(body), headers: { ...json, origin, ...headers },
  });
  const challenge = await (await post("auth/challenge", { address })).json() as { id: string; message: string };
  const verified = await post("auth/verify", { id: challenge.id, signature: await wallet.signMessage(challenge) });
  const cookie = verified.headers.get("set-cookie")!.split(";")[0];
  assert.match(cookie, /^__Host-community_session=/);
  const { csrf } = await verified.json() as { csrf: string };
  assert.equal((await post("logout", {}, { cookie })).status, 403);
  assert.equal((await post("logout", {}, { cookie, "x-csrf-token": csrf })).status, 200);
});

test("only controller revisions can list exact named HTTPS pages and preflight just the private calls", async t => {
  const { send, current, named } = await fixture(t, [page, other]);
  assert.deepEqual(parseWeb2Configuration(current), current);
  // Registration carries exactly the same list but cannot grant sign-in.
  current.configurationRevision = 1;
  assert.deepEqual(parseWeb2Configuration(current), current);
  assert.equal((await named("challenge", { address })).status, 403);
  assert.equal((await (await send(client)).json() as Record<string, unknown>).memberAccess, undefined);
  current.configurationRevision = 3;
  const unsupported = await named("challenge", { address });
  assert.equal(unsupported.status, 409);
  assert.deepEqual(await unsupported.json(), { error: "named_member_revision_unsupported" });
  current.configurationRevision = 2;
  for (const invalid of ["null", "*", "https://*.eth", "http://site.eth", "https://192.0.2.1",
    "https://[::1]", "https://2130706433", "https://a@site.eth", page + "/", page + "?a", page + "#a"])
    assert.throws(() => parseWeb2Configuration({ ...current, app: { ...current.app, memberOrigins: [invalid] } }));
  const preflight = (origin: string, headers = "content-type", path = "/api/named/challenge") => send(path, {
    method: "OPTIONS", headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": headers },
  });
  for (const from of ["null", "https://elsewhere.invalid", page + ".invalid", "https://192.0.2.1", "http://site.eth"]) {
    for (const response of [await preflight(from), await named("challenge", { address }, undefined, from)]) {
      assert.ok(!response.ok);
      assert.equal(response.headers.get("access-control-allow-origin"), null);
    }
  }
  const ok = await preflight(page);
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get("access-control-allow-origin"), page);
  assert.equal(ok.headers.get("access-control-allow-methods"), "POST");
  assert.equal(ok.headers.get("access-control-allow-credentials"), null);
  for (const path of ["/api/auth/challenge", "/api/logout", "/api/operator/rewards", "/api/named/challenge"])
    assert.equal((await preflight(page, "authorization,content-type", path)).headers.get("access-control-allow-origin"), null);
  assert.ok(!(await named("challenge", { address, communityId: h("f") })).ok);
  assert.ok(!(await named("challenge", { address, generation: 1 })).ok);
});

test("one ordinary proof opens only its named session, never a privileged cookie", async t => {
  const { send, named, login, origin, current, state } = await fixture(t, [page, other]);
  const { token, proof } = await login();
  assert.equal((await named("verify", proof)).status, 401);
  const session = await named("session", {}, token);
  assert.equal(session.status, 200);
  const view = await session.json() as Record<string, unknown>;
  assert.equal(view.mossAddress, address.toLowerCase());
  assert.equal(view.communityId, current.communityId);
  assert.equal(view.publisher, false);
  assert.ok(!view.operator && !view.rewardsOperator && !view.liveHost && !JSON.stringify(view).includes(token));
  for (const from of [other, origin]) assert.ok(!(await named("session", {}, token, from)).ok);
  assert.ok(!(await named("session", { communityId: h("f") }, token)).ok);
  const headers = { cookie: "__Host-community_session=" + token, authorization: "Bearer " + token };
  assert.equal((await send("/api/session", { headers })).status, 401);
  state.slow = true;
  assert.ok(!(await named("session", {}, token)).ok);
  state.slow = false;
  const logout = await named("logout", {}, token);
  assert.equal(logout.status, 200);
  assert.equal(logout.headers.get("set-cookie"), null);
  assert.equal((await named("session", {}, token)).status, 401);
  const again = await login();
  state.time += lease + 1;
  assert.equal((await named("session", {}, again.token)).status, 401);
});

test("late, concurrent and changed-authority answers cannot create a second session", async t => {
  const { challenge, named, state, current } = await fixture(t, [page, other]);
  const late = await challenge();
  state.time += 300_000;
  assert.equal((await named("verify", late)).status, 401);
  const proof = await challenge();
  assert.ok(!(await named("verify", proof, undefined, other)).ok);
  const answers = await Promise.all([named("verify", proof), named("verify", proof)]);
  assert.deepEqual(answers.map(r => r.status).sort(), [200, 401]);
  const pending = await challenge();
  state.afterProof = () => { current.configurationRevision++; };
  assert.ok(!(await named("verify", pending)).ok);
});

for (const change of ["removal", "generation", "move", "community"]) {
  test(change + " invalidates both open sessions and unused challenges", async t => {
    const { login, challenge, named, current, deployment } = await fixture(t, [page, other]);
    const { token } = await login();
    const proof = await challenge();
    if (change === "removal") current.app.memberOrigins = [other];
    if (change === "generation") current.configurationRevision++;
    if (change === "move") deployment.planId = "b".repeat(64);
    if (change === "community") {
      const { directoryInstanceId } = await import("../packages/community/shared-identity.ts");
      current.communityKey = deployment.directoryProfile.communityKey = h("c");
      current.communityId = deployment.directoryProfile.communityId = directoryInstanceId(6343, h("c"));
    }
    assert.ok(!(await named("verify", proof)).ok);
    assert.ok(!(await named("session", {}, token)).ok);
    if (change === "removal") assert.ok(!(await named("challenge", { address })).ok);
  });
}

test("setup, approved pages and signed challenges allow final digits but never numeric hosts", async t => {
  const { normalizeHandshakeName } = await import("../packages/community-setup/host-names.ts");
  const host = "site.club42", from = "https://" + host;
  assert.equal(normalizeHandshakeName(host), host);
  const { current, named } = await fixture(t, [from]);
  assert.deepEqual(parseWeb2Configuration(current), current);
  for (const numeric of ["site.123", "site.0x", "site.0x1f", "0xc0000201", "192.0.2.1", "[2001:db8::1]"]) {
    assert.equal(normalizeHandshakeName(numeric), null);
    assert.throws(() => parseWeb2Configuration({
      ...current, app: { ...current.app, memberOrigins: ["https://" + numeric] },
    }));
  }
  const challenge = await named("challenge", { address }, undefined, from);
  assert.equal(challenge.status, 200);
  const { id, message } = await challenge.json() as { id: string; message: string };
  assert.equal(parseSiweMessage(message).domain, host);
  assert.equal(parseSiweMessage(message).uri, from);
  const signature = await wallet.signMessage({ message });
  assert.equal((await named("verify", { id, signature }, undefined, from)).status, 200);
  const canonicalOrigin = "https://service.club2";
  const attributes = new Map([
    ["data-community-service", canonicalOrigin], ["data-community-origin", canonicalOrigin],
    ["data-community-id", current.communityId], ["data-member-generation", "2"],
  ]);
  Object.assign(globalThis, { location: new URL(from), document: {
    documentElement: { getAttribute: (name: string) => attributes.get(name) ?? null },
  } });
  t.after(() => { Reflect.deleteProperty(globalThis, "document"); Reflect.deleteProperty(globalThis, "location"); });
  const policy = await import(new URL("../apps/web/src/live/member-service.ts?digits", import.meta.url).href);
  assert.ok(policy.configureNamedMember({ communityId: current.communityId, canonicalOrigin,
    memberAccess: { origins: [from], generation: 2, authority: h("a") } }));
});

test("the installed page restores only this tab's matching grant and clears before offline logout", async t => {
  const { current, send, origin, state } = await fixture(t, [page]);
  // The fixture routes requests to the mounted application. Actual ingress
  // under the numeric destination is a separate deployment requirement.
  const destination = "https://192.0.2.44";
  const attributes = new Map([
    ["data-community-origin", origin], ["data-community-service", destination], ["data-community-id", current.communityId], ["data-member-generation", "2"],
  ]);
  Object.assign(globalThis, { location: new URL(page), document: {
    documentElement: { getAttribute: (name: string) => attributes.get(name) ?? null },
  } });
  t.after(() => { Reflect.deleteProperty(globalThis, "document"); Reflect.deleteProperty(globalThis, "location"); });
  const boot = await (await send(client)).json() as Record<string, unknown>;
  const grant = boot.memberAccess as { origins: string[]; generation: number; authority: string };
  assert.deepEqual(grant.origins, [page]);
  assert.equal(grant.generation, 2);
  assert.match(grant.authority, /^0x[0-9a-f]{64}$/);
  const tab = new Map<string, string>();
  let tokenReads = 0;
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
    setItem(key: string, value: string) { tab.set(key, value); },
    removeItem(key: string) { tab.delete(key); },
    getItem(key: string) {
      const value = tab.get(key);
      if (value && /^[0-9a-f]{64}$/.test(value)) tokenReads++;
      return value ?? null;
    },
  } });
  t.after(() => {
    if (originalStorage) Object.defineProperty(globalThis, "sessionStorage", originalStorage);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  });
  let calls = 0, loseLogout = false;
  const transport = async (url: string, init: RequestInit) => {
    calls++;
    assert.equal(new URL(url).origin, destination);
    assert.equal(new URL(url).search, "");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.equal(init.referrerPolicy, "no-referrer");
    const headers = new Headers(init.headers);
    assert.ok(!headers.has("cookie") && !headers.has("x-csrf-token"));
    const path = new URL(url).pathname;
    assert.equal(headers.has("authorization"), ["/api/named/session", "/api/named/logout"].includes(path));
    if (path === "/api/named/logout" && loseLogout) throw new Error("offline");
    headers.set("origin", page);
    return send(path, { ...init, headers });
  };
  const load = async (visit: number, config = boot, approved = true) => {
    const module = await import(new URL("../apps/web/src/live/member-service.ts?visit=" + visit, import.meta.url).href);
    assert.equal(module.configureNamedMember(config), approved);
    return (path: string, body?: object): Promise<Response> => module.memberFetch(path, body === undefined
      ? { headers: { accept: "application/json" } }
      : { method: "POST", headers: json, body: JSON.stringify(body) }, transport);
  };
  const ask = await load(1);
  const { checkNamedChallenge } = await import(new URL("../apps/web/src/live/named-challenge.ts", import.meta.url).href);
  const issue = async () => await (await ask("/api/auth/challenge", { address })).json() as { message: string; id: string };
  for (const skew of [-2_000, -600_000, 600_000, -90_000_000, 90_000_000]) {
    state.time = Date.now() - skew;
    const issued = await issue();
    if (Math.abs(skew) > 86_400_000) {
      assert.throws(() => checkNamedChallenge(issued, address));
      continue;
    }
    checkNamedChallenge(issued, address);
    const expires = new Date(state.time + 300_000).toISOString();
    assert.throws(() => checkNamedChallenge({
      ...issued, message: issued.message.replace(expires, new Date(state.time + 301_000).toISOString()),
    }, address));
    // The phone still accepts this exact text. The service has reached expiry.
    state.time += 300_000;
    checkNamedChallenge(issued, address);
    const signature = await wallet.signMessage({ message: issued.message });
    assert.equal((await ask("/api/auth/verify", { id: issued.id, signature })).status, 401);
  }
  state.time = Date.now();
  const { message, id } = await issue();
  assert.ok(message.includes(origin) && !message.includes(destination));
  checkNamedChallenge({ id, message }, address);
  assert.throws(() => checkNamedChallenge({ id, message: message.replace(origin, destination) }, address));
  const answer = await ask("/api/auth/verify", { id, signature: await wallet.signMessage({ message }) });
  assert.deepEqual(await answer.json(), { authenticated: true });
  assert.equal((await ask("/api/session")).status, 200);
  assert.equal((await ask(client)).status, 200);
  const before = calls;
  await assert.rejects(ask("/api/operator/rewards", {}));
  await assert.rejects(ask("/api/uploads", {}));
  assert.equal(calls, before);
  const saved = new Map(tab);
  assert.ok([...saved.values()].some(value => /^[0-9a-f]{64}$/.test(value)));
  const reload = await load(2);
  assert.equal((await reload("/api/session")).status, 200);
  assert.equal(calls, before + 1);
  loseLogout = true;
  const logout = reload("/api/logout", {});
  assert.equal(tab.size, 0);
  await assert.rejects(logout, /Community service unavailable/);
  assert.equal((await (await load(3))("/api/session")).status, 401);
  assert.equal(calls, before + 2);
  let visit = 3;
  const restore = () => {
    for (const [key, value] of saved) tab.set(key, value);
    tokenReads = 0;
  };
  for (const wrong of [
    { ...boot, canonicalOrigin: destination }, { ...boot, communityId: h("d") },
    { ...boot, memberAccess: { ...grant, generation: 3 } }, { ...boot, memberAccess: undefined },
  ]) {
    restore();
    await load(++visit, wrong, false);
    assert.equal(tab.size, 0);
    assert.equal(tokenReads, 0);
  }
  for (const change of ["plan", "page", "community"]) {
    restore();
    const updated = { ...boot, communityId: current.communityId as string, memberAccess: { ...grant } };
    if (change === "plan") updated.memberAccess.authority = h("d");
    if (change === "community") attributes.set("data-community-id", updated.communityId = h("f"));
    if (change === "page") {
      Object.assign(globalThis, { location: new URL(other) });
      updated.memberAccess.origins = [other];
    }
    const changed = await load(++visit, updated);
    assert.equal((await changed("/api/session")).status, 401);
    assert.equal(tab.size, 0);
    assert.equal(tokenReads, 0);
    Object.assign(globalThis, { location: new URL(page) });
    attributes.set("data-community-id", current.communityId);
  }
  restore();
  const revoked = await load(++visit);
  current.app.memberOrigins = [other];
  assert.equal((await revoked("/api/session")).status, 403);
  assert.equal(tab.size, 0);
});

test("a selected name carries the opt-in unchanged from registration through the controller proposal", async t => {
  const { hostedOriginFixture } = await import("./fixtures/web2-hosted-origin.ts");
  const { web2ActivationProposal } = await import("../apps/community-wizard/server/web2-activation-setup.ts");
  const { canonical, hashJson } = await import("../packages/community/common.ts");
  const setup = await hostedOriginFixture(t);
  const name = { kind: "ens", name: "site.eth" };
  const origins = [other, page];
  Object.assign(setup.inputs, { memberOrigins: origins });
  await setup.restart();
  const prepared = await setup.prepare(name);
  assert.deepEqual((prepared.selection as { memberOrigins?: string[] }).memberOrigins, origins);
  const registration = JSON.parse(setup.preparations[0]).config;
  assert.deepEqual(registration.app.memberOrigins, origins);
  await setup.send("authorize", { signature: "0x01" });
  await assert.rejects(setup.send("installation-prepare"), /stop before host effects/);
  const draft = setup.drafts[0];
  assert.deepEqual(draft.configuration, registration);
  const { sidecar, rev2Bytes } = await web2ActivationProposal(draft, {
    learningRecords: a("7"), danceVerdicts: a("9"), communityId: registration.communityId,
    directoryAddress: registration.directory,
  }, setup.state.now);
  const expected = { ...registration, configurationRevision: 2, learningRecords: a("7") };
  assert.equal(new TextDecoder().decode(rev2Bytes), canonical(expected));
  assert.equal(sidecar.configurationSha256, hashJson(expected));
  const off = await hostedOriginFixture(t);
  await off.prepare(name);
  const original = JSON.parse(off.preparations[0]).config;
  assert.deepEqual(original.app, { label: name.name, origin: off.state.origin });
  assert.equal(canonical(parseWeb2Configuration(original)), canonical(original));
  assert.equal(hashJson(parseWeb2Configuration(original)), hashJson(original));
});

test("session read renews a live named login until the ordinary lifetime, never past it", async t => {
  const { login, named, state, db } = await fixture(t, [page]);
  const { token } = await login();
  const began = state.time;
  const read = async () => {
    const response = await named("session", {}, token);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("set-cookie"), null);
    return await response.json() as { expiresAt: number; authorId: string; generation: number };
  };
  const first = await read();
  assert.equal(first.expiresAt, began + lease);
  assert.equal(first.generation, 2);
  state.time += lease - 1000;
  const second = await read();
  assert.equal(second.authorId, first.authorId);
  assert.equal(second.expiresAt, state.time + lease);
  state.time += lease - 1000;
  assert.equal((await read()).authorId, first.authorId);
  // Skip the intervening open-page reads by advancing only the rolling expiry.
  const end = began + 30 * 86400_000;
  await db.prepare("UPDATE community_sessions SET expires_at=?").bind(end - 1).run();
  state.time = end - 1000;
  assert.equal((await read()).expiresAt, end);
  state.time = end;
  assert.equal((await named("session", {}, token)).status, 401);
});

test("only the four song edits accept an optional draft revision", async t => {
  const { send } = await fixture(t, [page]);
  const upload = "/api/named/actions/uploads/" + crypto.randomUUID();
  const field = "x-pirate-song-revision";
  const preflight = (path: string, method: string, names: string) => send(path, {
    method: "OPTIONS", headers: { origin: page, "access-control-request-method": method,
      "access-control-request-headers": names },
  });
  // An unknown session reaches authentication only for a valid request.
  const attempt = async (path: string, method: string, type: string, revision: string) =>
    (await send(path, { method, headers: { origin: page, authorization: "Bearer " + "0".repeat(64),
      ...(type && { "content-type": type }), [field]: revision } })).status;
  const uuid = "01234567-89ab-4cde-8abc-0123456789ab";
  const results = [];
  for (const [method, suffix, type] of [
    ["PUT", "/artist", "application/json"], ["PUT", "/artwork", "image/jpeg"],
    ["DELETE", "/artwork", ""], ["POST", "/seal", "application/json"],
  ] as const) {
    const path = upload + suffix;
    const names = type ? "authorization,content-type" : "authorization";
    assert.equal((await preflight(path, method, names)).status, 204);
    for (const extra of ["," + field, ",x-pirate-unknown"])
      assert.equal((await preflight(path, method, names + "," + field + extra)).status, 404);
    for (const bad of ["", "1", "Initial", uuid.toUpperCase(), uuid.replace("-4", "-3"),
      uuid.replace("-8abc", "-cabc"), "initial, initial"])
      assert.equal(await attempt(path, method, type, bad), 404);
    const check = await preflight(path, method, names + "," + field);
    results.push([method + suffix, check.status, check.headers.get("access-control-allow-headers")?.includes(field),
      await attempt(path, method, type, "initial"), await attempt(path, method, type, uuid)]);
  }
  assert.equal((await preflight(upload + "/audio", "PUT", "authorization,content-type," + field)).status, 404);
  assert.equal(await attempt(upload + "/audio", "PUT", "audio/mpeg", uuid), 404);
  const video = "/api/named/actions/media/songs/" + h("a") + "/preflight";
  assert.equal(await attempt(video, "POST", "application/json", "initial"), 404);
  assert.equal(await attempt(video, "POST", "application/json", uuid), 404);
  assert.equal(await attempt(video, "POST", "application/json", "1"), 401);
  assert.deepEqual(results, ["PUT/artist", "PUT/artwork", "DELETE/artwork", "POST/seal"]
    .map(action => [action, 204, true, 401, 401]));
});

test("named posting authenticates before reading, retains ownership and never dispatches unlisted actions", async t => {
  const { login, send, named, current, state } = await fixture(t, [page, other]);
  const { token } = await login();
  const prefix = "/api/named/actions/";
  const headers = { origin: page, authorization: "Bearer " + token };
  const uploads = () => send(prefix + "uploads", { headers });
  const preflight = (path: string, method: string, names: string) => send(prefix + path, {
    method: "OPTIONS", headers: { origin: page, "access-control-request-method": method,
      "access-control-request-headers": names },
  });
  const response = await uploads();
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(await response.json(), { uploads: [] });
  assert.equal(response.headers.get("access-control-allow-origin"), page);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("access-control-allow-credentials"), null);
  const owner = await send(prefix + "profile/owner", { headers });
  assert.equal(owner.status, 200);
  assert.equal((await owner.json() as { communityId: string }).communityId, current.communityId);
  const id = "11111111-1111-4111-8111-111111111111";
  for (const [path, method, names] of [
    ["study/lessons", "POST", "authorization,content-type,x-study-account"],
    ["karaoke/attempt?postId=" + h("a"), "GET", "authorization,x-study-account"],
    ["karaoke/tickets/" + h("a") + "/streak", "GET", "authorization,x-study-account"],
    ["dance/captures", "POST", "authorization,content-type,x-dance-account"],
    ["media", "POST", "authorization,content-type,x-dance-account,x-dance-capture-id,x-dance-capture-hash"],
    ["media/" + id + "/upload", "PUT", "authorization,content-type,x-dance-account"],
    ["uploads", "POST", "authorization,content-type,idempotency-key"],
    ["uploads/" + id + "/audio", "PUT", "authorization,content-type"],
    ["media/" + id + "/upload", "PUT", "authorization,content-type,x-media-account"],
    ["media/songs/" + h("a") + "/preflight", "POST", "authorization,content-type,x-pirate-song-revision"],
  ] as const) {
    const answer = await preflight(path, method, names);
    assert.equal(answer.status, 204, path);
    assert.equal(answer.headers.get("access-control-allow-methods"), method);
  }
  for (const path of ["new-feature", "operator/rewards", "profile/owner/mutations/new",
    "setup", "_operator", "auth/verify", "live/setup", "uploads/new", "uploads?extra", "uploads/" + id + "/future",
    "media/" + id + "?unless=other", "media/feed", "media?cursor=x&other=y",
    "dance/queue", "jobs/unknown", "uploads%2Faudio", "uploads//audio", "named/session"]) {
    for (const method of ["GET", "POST", "PUT", "DELETE", "PATCH"]) {
      assert.ok(!(await preflight(path, method, "authorization")).ok, path);
      assert.ok(!(await send(prefix + path, { method, headers })).ok, path);
    }
  }
  for (const path of ["dance/queue", "dance/reviews/" + h("a") + "/verdict", "dance/songs/" + h("a") + "/switch",
    "dance/captures?unexpected", "media", "media/" + id + "/revoke"])
    assert.ok(!(await preflight(path, "POST", "authorization,content-type,x-dance-account")).ok, path);
  for (const path of ["karaoke/enrollment/revoke", "study/lessons/" + id + "/unknown", "karaoke/tickets?extra"])
    assert.ok(!(await preflight(path, "POST", "authorization,content-type,x-study-account")).ok, path);
  assert.ok(!(await preflight("uploads", "GET", "authorization,x-pirate-native-request")).ok);
  for (const change of [{ origin: other }, { origin: page + ".invalid" }, { cookie: "a=1" },
    { "x-csrf-token": "bad" }, { "x-pirate-unknown": "new" }, { "content-encoding": "gzip" }, { authorization: "" }] as Record<string, string>[])
    assert.ok(!(await send(prefix + "uploads", { headers: { ...headers, ...change } })).ok);
  assert.equal((await send(prefix + "uploads", { headers: { ...headers, "save-data": "on",
    "x-requested-with": "test.app", "x-unknown": "new", future: "field" } })).status, 200);
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({ pull(controller) { pulls++; controller.close(); } }, { highWaterMark: 0 });
  const attempt = await send(prefix + "uploads/" + id + "/audio", {
    method: "PUT", headers: { ...headers, authorization: "Bearer " + "0".repeat(64), "content-type": "audio/mpeg" },
    body, duplex: "half",
  } as RequestInit);
  assert.equal(attempt.status, 401);
  assert.equal(pulls, 0);
  const refused = await send(prefix + "uploads/" + id + "/artist", {
    method: "PUT", headers: { ...headers, ...json }, body: JSON.stringify({ artist: "Fixture group" }),
  });
  assert.equal(refused.status, 404);
  assert.equal(refused.headers.get("access-control-allow-origin"), page);
  state.slow = true;
  assert.ok(!(await uploads()).ok);
  state.slow = false;
  assert.equal((await named("logout", {}, token)).status, 200);
  assert.equal((await uploads()).status, 401);
});

test("named profile change keeps the account and canonical identity through receipt recovery", async t => {
  const { send, current, login, named } = await fixture(t, [page, other]);
  const { token } = await login();
  const headers = { origin: page, authorization: "Bearer " + token };
  const prefix = "/api/named/actions/", owner = prefix + "profile/owner";
  const get = async (path: string) => {
    const answer = await send(path, { headers });
    assert.equal(answer.status, 200, await answer.clone().text());
    return await answer.json() as import("../packages/community-profile/contracts.ts").OwnerProfile;
  };
  const before = await get(owner);
  const mutation = { mutationId: crypto.randomUUID(), expectedRevision: before.profile.revision,
    displayName: "Community member", bio: null, avatarRef: null, coverRef: null };
  const put = (origin = page) => send(owner, { method: "PUT", headers: { ...headers, ...json, origin },
    body: JSON.stringify(mutation) });
  assert.equal((await put(other)).status, 401);
  const saved = await put();
  assert.equal(saved.status, 200, await saved.clone().text());
  const after = await get(owner);
  assert.deepEqual(after, { ...before, profile: { ...before.profile, displayName: mutation.displayName,
    revision: before.profile.revision + 1 } });
  const receipt = await send(owner + "/mutations/" + mutation.mutationId, { headers });
  assert.deepEqual(await receipt.json(), { schema: "pirate.community-profile-receipt-read/1", receipt: await saved.json() });
  assert.deepEqual(await (await send("/api/public/authors/" + before.profile.authorId)).json(), after.profile);
  const notifications = await send(prefix + "notifications", { headers });
  assert.deepEqual(await notifications.json(), { schema: "pirate.community-notifications/1",
    communityId: current.communityId, viewerAuthorId: before.profile.authorId, items: [] });
  assert.equal((await named("logout", {}, token)).status, 200);
  assert.equal((await put()).status, 401);
});

test("named Live extends just this lease and an independent payer can only reserve and review the issued order", async t => {
  const { login, named, send, enableHost, state, db, current } = await fixture(t, [page, other]);
  enableHost();
  const began = state.time, end = began + 30 * 86400_000;
  const { token } = await login(), second = await login();
  const session = async (value: string) => (await named("session", {}, value)).json() as Promise<{
    liveHost: boolean; livePaid: boolean; expiresAt: number; liveRemainingMs: number;
  }>;
  const view = await session(token);
  assert.equal(view.liveHost, true);
  assert.equal(view.livePaid, true);
  assert.equal(view.expiresAt, began + lease);
  assert.equal(view.liveRemainingMs, end - began);
  const action = (path: string, value?: string, body?: object | null, origin = page) =>
    send("/api/named/actions/" + path, { method: body === undefined ? "GET" : "POST",
      headers: { origin, ...(body && json), ...(value && { authorization: "Bearer " + value }) },
      body: body ? JSON.stringify(body) : undefined });
  const check = async (answer: Response, status = 200) => {
    assert.equal(answer.status, status, await answer.clone().text());
    assert.equal(answer.headers.get("set-cookie"), null);
    return answer.json() as Promise<Record<string, string>>;
  };
  const title = "Evening session";
  const setup = () => action("live/setup", token, { requestId: crypto.randomUUID(), title });
  const created = await check(await setup(), 201);
  assert.equal((await session(token)).expiresAt, began + 2 * lease);
  assert.equal((await session(second.token)).expiresAt, began + lease);
  const invite = created.reservationPath!.split("/").pop()!;
  const link = "payer/live/payer/live-invite/" + invite;
  const sponsor = privateKeyToAccount(generatePrivateKey());
  const challenge = await check(await action(link + "/challenge", undefined, { address: sponsor.address }));
  assert.equal(parseSiweMessage(challenge.message!).uri, page + "/#/live-invite/" + invite);
  const signature = await sponsor.signMessage({ message: challenge.message! });
  const opened = await check(await action(link + "/verify", undefined, { id: challenge.id, signature }));
  assert.match(opened.token!, /^[a-f0-9]{64}$/);
  assert.equal(opened.title, title);
  const reserve = "payer/live/setup/reserve/" + invite;
  for (const denied of await Promise.all([action(reserve, token, null), action(link, opened.token, undefined, other),
    action(link.slice(0, -64) + "b".repeat(64), opened.token), action("live/active", opened.token),
    action("uploads", opened.token), named("session", {}, opened.token)]))
    await check(denied, 401);
  await check(await action(reserve, opened.token, null));
  await check(await action(reserve, opened.token, null));
  const id = (created.setup as unknown as { id: string }).id;
  const issued = await check(await action("live/setup/" + id + "/payment-link", token, null));
  const payment = await check(await action(link + "/continue", opened.token, null));
  assert.equal(payment.sponsorUrl, issued.sponsorUrl);
  const handle = payment.sponsorUrl!.split("/").pop()!;
  const review = "payer/live/payment-review/" + handle;
  await check(await action(review, opened.token), 401);
  const order = await check(await action(review, payment.token));
  assert.equal(order.handle, handle);
  assert.equal(Number(order.chainId), 100);
  assert.equal((await db.prepare("SELECT * FROM live_paid_orders").all()).results.length, 1);
  current.app.memberOrigins = [page];
  await check(await action(review, payment.token), 401);
});

test("less than a day before the fixed end refuses named setup before any checkout", async t => {
  const { login, send, enableHost, state, db } = await fixture(t, [page]);
  enableHost();
  const { token } = await login();
  const end = state.time + 30 * 86400_000;
  await db.prepare("UPDATE community_sessions SET expires_at=?").bind(end - 1).run();
  state.time = end - 86400_000 + 1;
  const response = await send("/api/named/actions/live/setup", {
    method: "POST", headers: { origin: page, ...json, authorization: "Bearer " + token },
    body: JSON.stringify({ requestId: crypto.randomUUID(), title: "Too late" }),
  });
  assert.equal(response.status, 401);
  assert.equal((await response.json() as { error: string }).error, "live_session_expiring");
  assert.equal((await db.prepare("SELECT * FROM live_paid_orders").all()).results.length, 0);
});

test("named chat checks the host, member, origin and session before admitting each message", async t => {
  const { db, current, login, named, send, state, enableHost } = await fixture(t, [page, other]);
  enableHost();
  const { token } = await login();
  const accountId = (await db.prepare("SELECT account_id FROM community_sessions").first<{ account_id: string }>())!.account_id;
  const visitor = privateKeyToAccount(generatePrivateKey());
  const challenge = await (await named("challenge", { address: visitor.address })).json() as { id: string; message: string };
  const member = (await (await named("verify", { id: challenge.id,
    signature: await visitor.signMessage({ message: challenge.message }) })).json() as { token: string }).token;
  assert.ok(member && member !== token);
  const postId = h("7"), { communityId } = current, now = state.time;
  const broadcast = { schema: "pirate.community-live-broadcast/1", id: crypto.randomUUID(), setupId: crypto.randomUUID(),
    accountId, communityId, postId, title: "Open room", slug: "open-room", postPath: "/posts/open-room/", state: "live",
    startedAtMs: now, replayUntilMs: now + 86400000, playlistPath: "live.m3u8", createdAtMs: now, updatedAtMs: now,
    hostCapture: { id: crypto.randomUUID(), lastAtMs: now } };
  await db.prepare(`INSERT INTO live_broadcasts
    (community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,admitted_at_ms,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,'live',?,?,?,?)`).bind(communityId, broadcast.id, broadcast.setupId, accountId, postId,
      broadcast.slug, JSON.stringify(broadcast), now, now, now).run();
  const path = "/api/named/actions/live-chat/" + postId;
  const write = (value: string, text: string, cursor = "start", origin = page, extra = {}, requestId = crypto.randomUUID()) =>
    send(path, { method: "POST", headers: { ...json, origin, "x-live-chat": cursor, "sec-fetch-site": "cross-site",
      ...(value && { authorization: "Bearer " + value }), ...extra }, body: JSON.stringify({ requestId, text }) });
  const accept = async (result: Response) => {
    assert.equal(result.status, 200, await result.clone().text());
    return result.json() as Promise<{ message: { id: string; isHost: boolean; authorId: string };
      chat: { cursor: string; reset: boolean; messages: { id: string }[] } }>;
  };
  const opening = await accept(await write(token, "Opening"));
  assert.equal(opening.message.isHost, true);
  const key = crypto.randomUUID(), cursor = opening.chat.cursor;
  const answer = await accept(await write(member, "Here", cursor, page, {}, key));
  assert.equal(answer.message.isHost, false);
  assert.notEqual(answer.message.authorId, opening.message.authorId);
  assert.equal(answer.chat.reset, false);
  assert.deepEqual(answer.chat.messages.map(m => m.id), [answer.message.id]);
  assert.equal((await accept(await write(member, "Here", answer.chat.cursor, page, {}, key))).message.id, answer.message.id);
  state.time += 1500;
  for (const result of [await write("", "Guest"), await write(token, "Moved", cursor, other),
    await write(token, "Malformed", "bad"), await write(token, "Capture", cursor, page, { "x-live-capture": crypto.randomUUID() }),
    await write(token, "Payer", cursor, page, { "x-live-payer": "1" }), await write(member, " ")])
    assert.ok(result.status >= 400 && result.status < 500, String(result.status));
  current.app.memberOrigins = [other];
  assert.equal((await write(token, "Removed")).status, 403);
  current.app.memberOrigins = [page, other];
  const room = await (await send("/api/public/live-post/open-room", { headers: { "x-live-chat": "start" } })).json() as
    { chat: { messages: { id: string }[] } };
  assert.deepEqual(room.chat.messages.map(m => m.id), [opening.message.id, answer.message.id]);
  await named("logout", {}, member);
  assert.equal((await write(member, "Logged out")).status, 401);
  await db.prepare("UPDATE community_sessions SET expires_at=?").bind(state.time - 1).run();
  assert.equal((await write(token, "Expired")).status, 401);
});

// Ways to fail: a bodyless POST/DELETE arrives with Content-Length: 0 and a non-null empty
// stream and is refused; namedAction forwards a consumed/non-null body to inner handlers;
// a body with bytes (with true, untrue, or missing length) is accepted or refused without
// access-control-allow-origin; a stalled stream waits forever; or OPTIONS on leaderboard
// with Content-Length: 0 is rejected or refuses a body without access-control-allow-origin.
test("every bodyless non-GET member action accepts an empty stream with Content-Length: 0 and refuses bytes or stalls", async t => {
  const { db, current, origin, deployment, login, state, send } = await fixture(t, [page]);
  const { token } = await login();
  const uuid = "11111111-1111-4111-8111-111111111111";
  const handle = "a".repeat(64);
  const lessonId = "lesson_0123456789abcdef";
  const samples: { method: string; path: string; headers?: Record<string, string> }[] = [
    { method: "POST", path: actionPrefix + "study/lessons/" + lessonId + "/abandon", headers: { "x-study-account": address } },
    { method: "POST", path: actionPrefix + "live/setup/" + uuid + "/payment-link" },
    { method: "POST", path: actionPrefix + "live/setup/" + uuid + "/go-live", headers: { "x-live-capture": uuid } },
    { method: "POST", path: actionPrefix + "live/payment-confirmation/" + handle, headers: { "x-live-durations": "1" } },
    { method: "POST", path: actionPrefix + "payer/live/payer/live-invite/" + handle + "/continue" },
    { method: "POST", path: actionPrefix + "payer/live/setup/reserve/" + handle },
    { method: "POST", path: actionPrefix + "payer/live/payment-progress/" + handle + "/opened" },
    { method: "DELETE", path: actionPrefix + "uploads/" + uuid + "/artwork" },
    { method: "POST", path: actionPrefix + "media/" + uuid + "/retry", headers: { "x-media-account": uuid } },
    { method: "POST", path: actionPrefix + "media/" + uuid + "/revoke" },
    { method: "DELETE", path: actionPrefix + "media/" + uuid, headers: { "x-media-account": uuid } },
  ];
  const emptyStream = () => new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
  const byteStream = () => new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array([1])); controller.close(); },
  });
  const rules = memberActionRoutes.filter(rule => !rule.limit && rule.method !== "GET");
  assert.ok(rules.length >= 10);
  for (const rule of rules) {
    const sample = samples.find(s => s.method === rule.method && rule.path.test(s.path));
    assert.ok(sample, "missing sample for bodyless rule: " + rule.method + " " + rule.path.source);
    const payer = sample.path.slice(actionPrefix.length).startsWith("payer/");
    const baseHeaders = { origin: page, authorization: "Bearer " + (payer ? handle : token), ...sample.headers };
    let dispatched: Request | undefined;
    const req = new Request(origin + sample.path, {
      method: sample.method,
      headers: { ...baseHeaders, "content-length": "0" },
      body: emptyStream(),
      duplex: "half",
    } as RequestInit);
    assert.notEqual(req.body, null, sample.path);
    const res = await namedAction(req, db, deployment.planId, new Headers(), async () => current, () => state.time, async inner => {
      dispatched = inner;
      return Response.json({ ok: true });
    });
    assert.equal(res.status, 200, sample.path);
    assert.ok(dispatched, sample.path);
    assert.equal(dispatched.body, null, sample.path);

    for (const lengthHeader of [{ "content-length": "1" }, { "content-length": "0" }, {}] as Record<string, string>[]) {
      let called = false;
      const badHeaders = new Headers();
      const bad = new Request(origin + sample.path, {
        method: sample.method,
        headers: { ...baseHeaders, ...lengthHeader },
        body: byteStream(),
        duplex: "half",
      } as RequestInit);
      await assert.rejects(
        () => namedAction(bad, db, deployment.planId, badHeaders, async () => current, () => state.time, async () => {
          called = true;
          return Response.json({ ok: true });
        }),
        (error: unknown) => error instanceof CommunityError && error.status === 400 && error.code === "invalid_request",
        sample.path,
      );
      assert.equal(called, false, sample.path);
      assert.equal(badHeaders.get("access-control-allow-origin"), page, sample.path);
      assert.equal(badHeaders.get("cache-control"), "no-store", sample.path);
      assert.equal(badHeaders.get("vary"), "Origin, Access-Control-Request-Method, Access-Control-Request-Headers", sample.path);
    }
  }

  const refusedThroughFetch = await send(actionPrefix + "payer/live/setup/reserve/" + handle, {
    method: "POST",
    headers: { origin: page, authorization: "Bearer " + handle, "content-length": "0" },
    body: byteStream(),
    duplex: "half",
  } as RequestInit);
  assert.equal(refusedThroughFetch.status, 400);
  assert.equal(refusedThroughFetch.headers.get("access-control-allow-origin"), page);
  assert.equal(refusedThroughFetch.headers.get("cache-control"), "no-store");
  assert.deepEqual(await refusedThroughFetch.json(), { error: "invalid_request" });

  let cancelled = false;
  const stalled = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  const started = performance.now();
  await assert.rejects(
    () => emptyBody(
      new Request(origin + actionPrefix + "payer/live/setup/reserve/" + handle, {
        method: "POST",
        headers: { origin: page, authorization: "Bearer " + handle },
        body: stalled,
        duplex: "half",
      } as RequestInit),
      50,
    ),
    (error: unknown) => error instanceof CommunityError && error.status === 400 && error.code === "invalid_request",
  );
  assert.equal(cancelled, true);
  assert.ok(performance.now() - started < 1000, "stalled empty-body stream waited too long");

  const boardPath = actionPrefix + "posts/" + h("a") + "/leaderboard";
  const boardPreflight = (body: ReadableStream<Uint8Array>, contentLength?: string) => new Request(origin + boardPath, {
    method: "OPTIONS",
    headers: {
      origin: page,
      "access-control-request-method": "GET",
      "access-control-request-headers": "authorization",
      ...(contentLength !== undefined ? { "content-length": contentLength } : {}),
    },
    body,
    duplex: "half",
  } as RequestInit);
  const boardOk = await namedAction(boardPreflight(emptyStream(), "0"), db, deployment.planId, new Headers(),
    async () => current, () => state.time, async () => assert.fail("preflight must not dispatch"),
    async () => Response.json({ ok: true }));
  assert.equal(boardOk.status, 204);
  const boardRefusalHeaders = new Headers();
  await assert.rejects(
    () => namedAction(boardPreflight(byteStream(), "0"), db, deployment.planId, boardRefusalHeaders,
      async () => current, () => state.time, async () => assert.fail("preflight must not dispatch"),
      async () => Response.json({ ok: true })),
    (error: unknown) => error instanceof CommunityError && error.status === 400 && error.code === "invalid_request",
  );
  assert.equal(boardRefusalHeaders.get("access-control-allow-origin"), page);
  assert.equal(boardRefusalHeaders.get("cache-control"), "no-store");
  assert.equal(boardRefusalHeaders.get("vary"), "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
});

test("reserve, payment link, Go live and deleting a video pass through the real phone-actions relay without a body", async t => {
  const { db, current, origin, deployment, login, state } = await fixture(t, [page]);
  const { token } = await login();
  const uuid = "11111111-1111-4111-8111-111111111111";
  const handle = "a".repeat(64);
  const dir = await mkdtemp(join(tmpdir(), "empty-post-relay-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const leaf = await sharedLeaf(dir, "DNS:localhost,IP:127.0.0.1", "localhost");
  const [cert, key] = await Promise.all([readFile(leaf.tlsCertFile), readFile(leaf.tlsKeyFile)]);
  const seen: { method: string; url: string; contentLength: string | undefined; hadBody: boolean; innerBody: Request["body"] }[] = [];
  const upstreamServer = createHttpsServer({ cert, key }, async (req, res) => {
    const reqHeaders = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) reqHeaders.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
    const hasBody = req.method !== "GET" && req.method !== "HEAD" &&
      (req.headers["content-length"] !== undefined || req.headers["transfer-encoding"] !== undefined);
    const webRequest = new Request(origin + req.url!, {
      method: req.method,
      headers: reqHeaders,
      ...(hasBody ? { body: Readable.toWeb(req) as unknown as BodyInit, duplex: "half" } : {}),
    } as RequestInit);
    const security = new Headers();
    try {
      const reply = await namedAction(webRequest, db, deployment.planId, security, async () => current, () => state.time, async inner => {
        seen.push({
          method: req.method!,
          url: req.url!,
          contentLength: req.headers["content-length"],
          hadBody: webRequest.body !== null,
          innerBody: inner.body,
        });
        return Response.json({ ok: true });
      });
      res.writeHead(reply.status, Object.fromEntries(reply.headers));
      res.end(Buffer.from(await reply.arrayBuffer()));
    } catch (error) {
      const status = error instanceof CommunityError ? error.status : 500;
      const code = error instanceof CommunityError ? error.code : "internal_error";
      res.writeHead(status, { ...Object.fromEntries(security), "content-type": "application/json" });
      res.end(JSON.stringify({ error: code }));
    }
  });
  await once(upstreamServer.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise<void>(resolve => {
    upstreamServer.closeAllConnections?.();
    upstreamServer.close(() => resolve());
  }));
  const upstreamAddr = upstreamServer.address();
  assert(upstreamAddr && typeof upstreamAddr !== "string");
  const ac = new AbortController();
  const agent = new Agent({ ca: cert, servername: "localhost", checkServerIdentity: () => undefined });
  t.after(() => { ac.abort(); agent.destroy(); });
  const entrance = phoneActions(
    { origin, upstream: "https://127.0.0.1:" + upstreamAddr.port, phone: { origins: [page] } } as unknown as Parameters<typeof phoneActions>[0],
    { get: async () => ({ agent, signal: ac.signal, invalidate: () => {} }) } as unknown as Parameters<typeof phoneActions>[1],
    current.communityId,
  );
  t.after(() => entrance.close());
  const relayServer = createHttpServer((req, res) => {
    void entrance.serve(req, res, false).catch(() => res.destroy());
  });
  await once(relayServer.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise<void>(resolve => {
    relayServer.closeAllConnections?.();
    relayServer.close(() => resolve());
  }));
  const relayAddr = relayServer.address();
  assert(relayAddr && typeof relayAddr !== "string");
  const sendRelay = (method: string, path: string, headers: Record<string, string>, body?: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest({
        host: "127.0.0.1", port: relayAddr.port, method, path, agent: false,
        headers: {
          Origin: page, "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty", ...headers,
          ...(body !== undefined ? { "Content-Length": String(Buffer.byteLength(body)) } : {}),
        },
      }, res => {
        let data = "";
        res.on("data", chunk => { data += chunk; });
        res.once("end", () => resolve({ status: res.statusCode!, body: data }));
      });
      req.once("error", reject);
      req.end(body);
    });

  const actions: { method: string; path: string; headers: Record<string, string> }[] = [
    { method: "POST", path: actionPrefix + "payer/live/setup/reserve/" + handle, headers: { Authorization: "Bearer " + handle } },
    { method: "POST", path: actionPrefix + "live/setup/" + uuid + "/payment-link", headers: { Authorization: "Bearer " + token } },
    { method: "POST", path: actionPrefix + "live/setup/" + uuid + "/go-live", headers: { Authorization: "Bearer " + token, "X-Live-Capture": uuid } },
    { method: "DELETE", path: actionPrefix + "media/" + uuid, headers: { Authorization: "Bearer " + token, "X-Media-Account": uuid } },
  ];
  for (const action of actions) {
    const answer = await sendRelay(action.method, action.path, action.headers, "");
    assert.equal(answer.status, 200, action.path + ": " + answer.body);
    assert.equal(answer.body, '{"ok":true}');
  }
  assert.equal(seen.length, 4);
  for (const entry of seen) {
    assert.equal(entry.innerBody, null, entry.url);
    if (entry.method === "POST") {
      assert.equal(entry.contentLength, "0", entry.url);
      assert.equal(entry.hadBody, true, entry.url);
    }
  }
  const refused = await sendRelay("POST", actionPrefix + "payer/live/setup/reserve/" + handle, { Authorization: "Bearer " + handle }, "x");
  assert.equal(refused.status, 413);
  assert.equal(seen.length, 4);
});
