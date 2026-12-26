// Failure modes for the read-only Handshake public-zone check:
// 1. Missing resolver -> unavailable, never claims a tick or queries ICANN DNS.
// 2. Resolver timeout / SERVFAIL / REFUSED / truncated TCP -> unavailable, zero ticks.
// 3. Matching A and TLSA (including two overlapping TLSA rotation pins) -> matched.
// 4. Missing or wrong A or TLSA -> mismatch on the wrong record, tick only on what matched.
// 5. Extra A, extra TLSA, AAAA or CNAME -> flagged "remove" and overall state "wrong".
// 6. Out-of-bailiwick / wrong-owner answer in packet -> ignored, never produces a tick.
// 7. UDP response with TC=1 -> falls back to TCP and verifies cleanly.
// 8. Copy-all formatting omits "remove" rows and formats both TLD and hostname records.
import test from "node:test";
import assert from "node:assert/strict";
import { DNS_TYPE_CODES } from "../../../packages/community-names/hns-regtest-dns.ts";
import { checkHandshakeRecords } from "../server/web2-handshake-check.ts";
import { handshakeRecords } from "../server/web2-handshake-records.ts";
import { formatHandshakeCopyAll, formatHandshakeDisplayValue } from "../src/setup/handshake-model.ts";
import { startWireDnsFixture } from "./handshake-dns-fixture.ts";

const SPKI_1 = "4d".repeat(32);
const SPKI_2 = "9a".repeat(32);
const EXPECTED = handshakeRecords(
  { hnsHostname: "club.hns-test", allowedSpkiSha256: [SPKI_1] },
  "203.0.113.10",
);
const ROTATING = handshakeRecords(
  { hnsHostname: "club.hns-test", allowedSpkiSha256: [SPKI_1, SPKI_2] },
  "203.0.113.10",
);

test("without a configured Handshake resolver, check fails closed as unavailable", async () => {
  const result = await checkHandshakeRecords(EXPECTED, undefined, () => 1700);
  assert.deepEqual(result, { state: "unavailable", checkedAt: 1700 });
});

test("wire UDP/TCP check marks exact A and TLSA records matched and handles rotation", async (t) => {
  const dns = await startWireDnsFixture(({ name, type }) => {
    if (name === "club.hns-test." && type === DNS_TYPE_CODES.A) {
      return { answers: [{ name, type: "A", value: "203.0.113.10" }] };
    }
    if (name === "_443._tcp.club.hns-test." && type === DNS_TYPE_CODES.TLSA) {
      return {
        answers: [
          { name, type: "TLSA", value: `3 1 1 ${SPKI_1}` },
          { name, type: "TLSA", value: `3 1 1 ${SPKI_2}` },
        ],
      };
    }
    return { rcode: 0, answers: [] };
  });
  t.after(() => dns.close());

  const result = await checkHandshakeRecords(
    ROTATING,
    { host: dns.host, port: dns.port, timeoutMs: 2000 },
    () => 1800,
  );
  assert.equal(result.state, "matched");
  assert.equal(result.checkedAt, 1800);
  assert.deepEqual(
    result.records.map((r) => [r.type, r.status]),
    [
      ["A", "matched"],
      ["TLSA", "matched"],
      ["TLSA", "matched"],
    ],
  );
});

test("wire check reports mismatch on missing/wrong records and remove on extra A, AAAA, CNAME and TLSA", async (t) => {
  const dns = await startWireDnsFixture(({ name, type }) => {
    if (name === "club.hns-test." && type === DNS_TYPE_CODES.A) {
      return {
        answers: [
          { name, type: "A", value: "203.0.113.10" },
          { name, type: "A", value: "198.51.100.7" },
        ],
      };
    }
    if (name === "club.hns-test." && type === DNS_TYPE_CODES.AAAA) {
      return { answers: [{ name, type: "AAAA", value: "2001:db8::1" }] };
    }
    if (name === "club.hns-test." && type === DNS_TYPE_CODES.CNAME) {
      return { answers: [{ name, type: "CNAME", value: "old.example." }] };
    }
    if (name === "_443._tcp.club.hns-test." && type === DNS_TYPE_CODES.TLSA) {
      return { rcode: 3, answers: [] };
    }
    return { rcode: 0, answers: [] };
  });
  t.after(() => dns.close());

  const result = await checkHandshakeRecords(
    EXPECTED,
    { host: dns.host, port: dns.port, timeoutMs: 2000 },
    () => 1900,
  );
  assert.equal(result.state, "wrong");
  assert.deepEqual(result.records, [
    { type: "A", at: "club.hns-test", value: "203.0.113.10", status: "matched" },
    { type: "TLSA", at: "_443._tcp.club.hns-test", value: `3 1 1 ${SPKI_1}`, status: "mismatch" },
    { type: "CNAME", at: "club.hns-test", value: "old.example.", status: "remove" },
    { type: "AAAA", at: "club.hns-test", value: "2001:db8::1", status: "remove" },
    { type: "A", at: "club.hns-test", value: "198.51.100.7", status: "remove" },
  ]);
});

test("truncated UDP answer falls back to TCP; SERVFAIL, timeout and wrong-owner answers never claim ticks", async (t) => {
  const dns = await startWireDnsFixture(({ name, type, transport }) => {
    if (transport === "udp" && type === DNS_TYPE_CODES.TLSA) {
      return { tc: true, answers: [] };
    }
    if (name === "club.hns-test." && type === DNS_TYPE_CODES.A) {
      return { answers: [{ name, type: "A", value: "203.0.113.10" }] };
    }
    if (name === "_443._tcp.club.hns-test." && type === DNS_TYPE_CODES.TLSA) {
      return { answers: [{ name, type: "TLSA", value: `3 1 1 ${SPKI_1}` }] };
    }
    return { rcode: 0, answers: [] };
  });
  t.after(() => dns.close());

  const fallback = await checkHandshakeRecords(
    EXPECTED,
    { host: dns.host, port: dns.port, timeoutMs: 2000 },
    () => 2000,
  );
  assert.equal(fallback.state, "matched");
  assert.ok(dns.calls.some((c) => c.transport === "tcp" && c.type === DNS_TYPE_CODES.TLSA));

  // Wrong-owner A answer must be ignored.
  dns.setHandler(({ name, type }) => {
    if (type === DNS_TYPE_CODES.A) {
      return { answers: [{ name: "other.hns-test.", type: "A", value: "203.0.113.10" }] };
    }
    if (name === "_443._tcp.club.hns-test." && type === DNS_TYPE_CODES.TLSA) {
      return { answers: [{ name, type: "TLSA", value: `3 1 1 ${SPKI_1}` }] };
    }
    return { rcode: 0, answers: [] };
  });
  const wrongOwner = await checkHandshakeRecords(
    EXPECTED,
    { host: dns.host, port: dns.port, timeoutMs: 2000 },
    () => 2001,
  );
  assert.equal(wrongOwner.state, "wrong");
  assert.equal(wrongOwner.records[0]?.status, "mismatch");

  // SERVFAIL on any query fails closed as unavailable.
  dns.setHandler(({ type }) => (type === DNS_TYPE_CODES.TLSA ? { rcode: 2 } : { rcode: 0, answers: [] }));
  const servfail = await checkHandshakeRecords(
    EXPECTED,
    { host: dns.host, port: dns.port, timeoutMs: 2000 },
    () => 2002,
  );
  assert.deepEqual(servfail, { state: "unavailable", checkedAt: 2002 });

  // Timeout fails closed as unavailable.
  dns.setHandler(() => null);
  const timedOut = await checkHandshakeRecords(
    EXPECTED,
    { host: dns.host, port: dns.port, timeoutMs: 200 },
    () => 2003,
  );
  assert.deepEqual(timedOut, { state: "unavailable", checkedAt: 2003 });
});

test("Copy all excludes Remove rows and preserves record order", () => {
  assert.equal(
    formatHandshakeCopyAll([
      { type: "TXT", value: "verify=abc", status: "matched" },
      { type: "GLUE4", value: "ns1.boys. 192.0.2.1", status: "mismatch" },
      { type: "NS", value: "ns1.oldhost.net.", status: "remove" },
    ]),
    "TXT verify=abc\nGLUE4 ns1.boys. 192.0.2.1",
  );
  assert.equal(
    formatHandshakeCopyAll([
      { type: "A", at: "club.hns-test", value: "203.0.113.10", status: "matched" },
      { type: "TLSA", at: "_443._tcp.club.hns-test", value: `3 1 1 ${SPKI_1}`, status: "mismatch" },
      { type: "AAAA", at: "club.hns-test", value: "2001:db8::1", status: "remove" },
    ]),
    `club.hns-test A 203.0.113.10\n_443._tcp.club.hns-test TLSA 3 1 1 ${SPKI_1}`,
  );
  assert.equal(formatHandshakeDisplayValue(`3 1 1 ${SPKI_1}`), "3 1 1 4d4d4d4d…4d4d4d4d");
  assert.equal(formatHandshakeDisplayValue("203.0.113.10"), "203.0.113.10");
  assert.equal(formatHandshakeDisplayValue("ns1.boys. 192.0.2.1"), "ns1.boys. 192.0.2.1");
});
