import assert from "node:assert/strict";
import { test } from "node:test";
import type { CommunityJoinView } from "../api-contract.ts";
import {
  acceptedJoin, createCommunityMembership, type MemberOwner,
} from "./community-membership.ts";

const wallet = "0x1111111111111111111111111111111111111111";
const joined: CommunityJoinView = {
  schema: "pirate.community-join/1", ownerScope: "fixture-owner-scope", revision: 2,
  state: "accepted", receipt: { joinId: "fixture-join", acceptedAtMs: 1000 },
};
const notJoined: CommunityJoinView = {
  schema: "pirate.community-join/1", ownerScope: "fixture-owner-scope", revision: 1,
  state: "not_joined",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json" },
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function harness(handler: (path: string, init: RequestInit) => Promise<Response> | Response) {
  let owner: MemberOwner | null = { key: "fixture-session-a", csrf: "fixture-csrf", wallet };
  let keys = 0;
  const calls: { path: string; init: RequestInit }[] = [];
  const auth: (number | string)[] = [];
  const fixtureFetch: typeof fetch = async (input, init = {}) => {
    const path = String(input), method = init.method ?? "GET";
    calls.push({ path, init });
    return path === "/api/community/join" && ["GET", "POST"].includes(method)
      ? handler(path, init) : json({ error: "member_route_not_found" }, 404);
  };
  const controller = createCommunityMembership({
    owner: () => owner, newKey: () => "fixture-idempotency-" + ++keys,
    fetch: fixtureFetch,
    authLost: status => { auth.push(status); owner = null; },
    changed: () => {},
  });
  controller.sync();
  return {
    controller, calls, auth, keys: () => keys,
    setOwner: (value: MemberOwner | null) => { owner = value; controller.sync(); },
  };
}

test("Join POST ACK alone never makes Joined; only accepted observational readback does", async () => {
  let committed = false, permitReadback = false;
  const h = harness((path, init) => {
    assert.equal(path, "/api/community/join");
    if (init.method === "POST") { committed = true; return json(joined); }
    return json(committed && permitReadback ? joined : notJoined);
  });
  await h.controller.join();
  assert.equal(acceptedJoin(h.controller.state()), false);
  permitReadback = true;
  await h.controller.loadJoin();
  assert.equal(acceptedJoin(h.controller.state()), true);
  assert.equal(h.calls.filter(call => call.init.method === "POST").length, 1);
  const write = h.calls.find(call => call.init.method === "POST")!;
  assert.deepEqual(JSON.parse(String(write.init.body)), { idempotencyKey: "fixture-idempotency-1" });
  assert.equal(write.init.credentials, "same-origin");
  assert.equal(new Headers(write.init.headers).get("x-csrf-token"), "fixture-csrf");
});

test("lost Join ACK retains the one command and recovers through GET; login is not Join", async () => {
  let committed = false;
  const h = harness((_path, init) => {
    if (init.method === "POST") { committed = true; throw Error("fixture lost ACK"); }
    return json(committed ? joined : notJoined);
  });
  await h.controller.loadJoin();
  assert.equal(h.calls.filter(call => call.init.method === "POST").length, 0);
  assert.equal(acceptedJoin(h.controller.state()), false);
  await h.controller.join();
  await h.controller.join();
  assert.equal(acceptedJoin(h.controller.state()), true);
  assert.equal(h.calls.filter(call => call.init.method === "POST").length, 1);
  assert.equal(h.keys(), 1);
});

test("explicit Join waits for the existing session read and concurrent clicks produce one command", async () => {
  const firstRead = deferred<Response>();
  let reads = 0, committed = false;
  const h = harness((_path, init) => {
    if (init.method === "POST") { committed = true; return json(joined); }
    if (++reads === 1) return firstRead.promise;
    return json(committed ? joined : notJoined);
  });
  const loading = h.controller.loadJoin();
  const click = h.controller.join(), repeatClick = h.controller.join();
  assert.equal(h.calls.filter(call => call.init.method === "POST").length, 0);
  firstRead.resolve(json(notJoined));
  await Promise.all([loading, click, repeatClick]);
  assert.equal(h.calls.filter(call => call.init.method === "POST").length, 1);
  assert.equal(h.keys(), 1);
  assert.equal(acceptedJoin(h.controller.state()), true);
});

test("an explicit Join retry after definitive not_joined retains exactly the original key/body", async () => {
  let writes = 0;
  const h = harness((_path, init) => {
    if (init.method === "POST") { writes++; if (writes === 1) throw Error("fixture request never arrived"); }
    return json(writes >= 2 ? joined : notJoined);
  });
  await h.controller.join();
  assert.equal(acceptedJoin(h.controller.state()), false);
  await h.controller.join();
  const commands = h.calls.filter(call => call.init.method === "POST");
  assert.equal(commands.length, 2);
  assert.equal(commands[0]!.init.body, commands[1]!.init.body);
  assert.equal(h.keys(), 1);
  assert.equal(acceptedJoin(h.controller.state()), true);
});

test("HTML/empty 401 and 403 synchronously mask prior private facts before body parsing", async () => {
  for (const status of [401, 403] as const) {
    let lost = false;
    const h = harness(() => {
      if (!lost) return json(joined);
      const response = new Response(status === 401 ? "<html>expired</html>" : null, { status });
      response.json = () => { throw Error("must not parse an auth-loss body"); };
      return response;
    });
    await h.controller.loadJoin();
    assert.equal(acceptedJoin(h.controller.state()), true);
    lost = true; await h.controller.loadJoin();
    assert.equal(h.controller.state().join, null);
    assert.deepEqual(h.auth, [status]);
  }
});

test("cross-owner response masks prior private facts and never installs another owner's data", async () => {
  let foreign = false;
  const h = harness(() => json(foreign ? { ...joined, ownerScope: "another-owner", revision: 3 } : joined));
  await h.controller.loadJoin();
  foreign = true; await h.controller.loadJoin();
  assert.equal(h.controller.state().join, null);
  assert.deepEqual(h.auth, ["scope_changed"]);
});

test("a valid-looking refusal on 401/403 is masked before parsing, never retained as owner data", async () => {
  for (const status of [401, 403] as const) {
    let lost = false, parsed = false;
    const h = harness(() => {
      if (!lost) return json(joined);
      const response = json({ ...notJoined, state: "blocked", reason: "service_unavailable",
        correction: "This authenticated-looking body must not be parsed." }, status);
      response.json = async () => { parsed = true; throw Error("auth body must not be read"); };
      return response;
    });
    await h.controller.loadJoin();
    lost = true; await h.controller.loadJoin();
    assert.equal(parsed, false);
    assert.equal(h.controller.state().join, null);
    assert.deepEqual(h.auth, [status]);
  }
});

test("a request the browser could not make shows our words, never the browser's", async () => {
  const h = harness(() => { throw new TypeError("Failed to fetch"); });
  await h.controller.loadJoin();
  assert.equal(h.controller.state().error, "Check the original request again.");
});
