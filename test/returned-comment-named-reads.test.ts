import assert from "node:assert/strict";
import test from "node:test";
import { memberAction } from "../packages/community/member-actions.ts";
import { publicEngagement, publicRead } from "../packages/community/member-reads.ts";
import { phoneRead } from "../packages/community/phone-reads.ts";

const post = "posts/0x" + "a".repeat(64);
const guest = "/api/public/" + post + "/engagement";
const member = "/api/named/actions/" + post + "/engagement";
const cursor = "cursor=" + "b".repeat(64);
const auth = { authorization: "Bearer " + "c".repeat(64) };
const write = new Headers({ ...auth, "content-type": "application/json" });
const preflight = (method: string, fields: string) => new Headers({
  "access-control-request-method": method, "access-control-request-headers": fields,
});

test("named engagement keeps the thread, cursor and vote reads separate", () => {
  for (const query of ["", "?" + cursor, "?view=vote"]) {
    assert.ok(publicEngagement(guest + query));
    assert.ok(publicRead(guest + query));
    assert.equal(phoneRead(guest + query), "json");
    for (const entrance of [false, true]) {
      const route = memberAction(member + query, "GET", new Headers(auth), entrance);
      assert.ok(route);
      assert.equal(route.limit, 0);
      assert.equal(route.evenBlocked, true);
      const cors = memberAction(member + query, "OPTIONS", preflight("GET", "authorization"), entrance);
      assert.equal(cors?.method, "GET");
      assert.deepEqual(cors?.fields, ["authorization"]);
    }
  }
});

test("the named vote read keeps member authority and cannot extend other routes", () => {
  const path = member + "?view=vote";
  assert.equal(publicRead(path), false);
  assert.equal(phoneRead(path), undefined);
  assert.equal(publicRead("/api/public/" + post + "?view=vote"), false);
  assert.equal(memberAction("/api/named/actions/profile/owner?view=vote", "GET", new Headers(auth)), undefined);
  for (const entrance of [false, true]) {
    assert.equal(memberAction(path, "GET", new Headers(), entrance), undefined);
    assert.equal(memberAction(path, "GET", new Headers({ ...auth, cookie: "session=invalid" }), entrance), undefined);
    assert.equal(memberAction(path, "OPTIONS", preflight("GET", "authorization,content-type"), entrance), undefined);
  }
});

test("only the exact private moderation receipt query crosses the named entrance", () => {
  const receipt = "?receipt=00000000-0000-4000-8000-000000000001&kind=remove&commentId=" + "b".repeat(64)
    + "&communityId=0x" + "c".repeat(64) + "&authorId=0x" + "d".repeat(64);
  for (const entrance of [false, true]) {
    for (const query of [receipt, receipt.replace("remove", "delete")]) {
      assert.equal(memberAction(member + query, "GET", new Headers(auth), entrance)?.limit, 0);
      assert.equal(memberAction(member + query, "OPTIONS", preflight("GET", "authorization"), entrance)?.method, "GET");
      assert.equal(memberAction(member + query, "GET", new Headers(), entrance), undefined);
      assert.equal(memberAction(member + query, "POST", write, entrance), undefined);
      assert.equal(publicRead(guest + query), false);
      assert.equal(phoneRead(guest + query), undefined);
    }
    for (const query of [receipt + "&" + cursor, receipt + "&kind=delete", receipt.slice(0, -1),
      receipt.replace("remove", "vote")])
      assert.equal(memberAction(member + query, "GET", new Headers(auth), entrance), undefined);
  }
});

test("named engagement refuses mixed, repeated and inexact reads and every POST query", () => {
  const invalid = ["?view=vote&" + cursor, "?" + cursor + "&view=vote", "?view=vote&view=vote",
    "?" + cursor + "&" + cursor, "?view=vote&extra=1", "?view=vote&", "?view=Vote", "?view=%76ote", "?view="];
  for (const query of invalid) {
    assert.equal(publicEngagement(guest + query), false, query);
    assert.equal(publicRead(guest + query), false, query);
    assert.equal(phoneRead(guest + query), undefined, query);
    assert.equal(memberAction(member + query, "GET", new Headers(auth)), undefined, query);
    assert.equal(memberAction(member + query, "OPTIONS", preflight("GET", "authorization")), undefined, query);
  }
  const options = preflight("POST", "authorization,content-type");
  assert.ok(memberAction(member, "POST", write));
  assert.ok(memberAction(member, "OPTIONS", options));
  for (const query of ["?view=vote", "?" + cursor, ...invalid]) {
    assert.equal(memberAction(member + query, "POST", write), undefined, query);
    assert.equal(memberAction(member + query, "OPTIONS", options), undefined, query);
  }
});
