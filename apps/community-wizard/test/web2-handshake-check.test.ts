// Failure modes for the read-only Handshake public-zone check:
// 1. Missing or malformed resolver -> unavailable / refused at startup, never claims a tick.
// 2. Non-response (QR=0), non-recursive (RA=0), timeout, SERVFAIL, REFUSED, truncated TCP -> unavailable.
// 3. Unsigned answers (AD=0) -> "unconfirmed" without ticks; AD=1 required for "matched".
// 4. Absent records (NXDOMAIN or empty NOERROR without conflicts) -> calm "not-found", not "mismatch".
// 5. Present-and-different A or TLSA -> "mismatch"; extra A, TLSA, AAAA or CNAME -> "remove", state "wrong".
// 6. Out-of-bailiwick / wrong-owner answer -> ignored, never produces a tick.
// 7. UDP TC=1 -> TCP fallback; DNS names refuse labels > 63 and wire names > 255 bytes.
// 8. Resolver given by hostname ("localhost") or long IPv6 ("0:0:0:0:0:0:0:1") works over real sockets.
// 9. Copy-all omits "remove" rows and appends trailing dots on FQDNs.
import test from "node:test";
import assert from "node:assert/strict";
import {
  DNS_TYPE_CODES,
  canonicalizeIpAddress,
  parseDnsResponse,
} from "../../../packages/community-names/hns-regtest-dns.ts";
import {
  checkHandshakeRecords,
  validateHandshakeResolver,
} from "../server/web2-handshake-check.ts";
import { handshakeRecords } from "../server/web2-handshake-records.ts";
import {
  formatHandshakeCopyAll,
  formatHandshakeDisplayValue,
} from "../src/setup/handshake-model.ts";
import { startWireDnsFixture } from "./handshake-dns-fixture.ts";

const SPKI_1 = "4d".repeat(32);
const SPKI_2 = "9a".repeat(32);
const SPKI_OTHER = "ff".repeat(32);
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

test("DNSSEC-validated (AD=1, RA=1) wire check marks exact A and TLSA records matched and handles rotation", async (t) => {
  const dns = await startWireDnsFixture(({ name, type }) => {
    if (name === "club.hns-test." && type === DNS_TYPE_CODES.A) {
      return { ad: true, answers: [{ name, type: "A", value: "203.0.113.10" }] };
    }
    if (name === "_443._tcp.club.hns-test." && type === DNS_TYPE_CODES.TLSA) {
      return {
        ad: true,
        answers: [
          { name, type: "TLSA", value: `3 1 1 ${SPKI_1}` },
          { name, type: "TLSA", value: `3 1 1 ${SPKI_2}` },
        ],
      };
    }
    return { rcode: 0, ad: true, answers: [] };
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

test("unsigned (AD=0) answers never produce ticks, and QR=0 or RA=0 fail closed as unavailable", async (t) => {
  // All values present, but AD=0 -> state "unconfirmed", zero matched ticks.
  const dns = await startWireDnsFixture(({ name, type }) => {
    if (name === "club.hns-test." && type === DNS_TYPE_CODES.A) {
      return { ad: false, answers: [{ name, type: "A", value: "203.0.113.10" }] };
    }
    if (name === "_443._tcp.club.hns-test." && type === DNS_TYPE_CODES.TLSA) {
      return { ad: false, answers: [{ name, type: "TLSA", value: `3 1 1 ${SPKI_1}` }] };
    }
    return { rcode: 0, ad: false, answers: [] };
  });
  t.after(() => dns.close());

  const unsigned = await checkHandshakeRecords(
    EXPECTED,
    { host: dns.host, port: dns.port, timeoutMs: 2000 },
    () => 1810,
  );
  assert.equal(unsigned.state, "unconfirmed");
  assert.deepEqual(
    unsigned.records.map((r) => [r.type, r.status]),
    [
      ["A", "unconfirmed"],
      ["TLSA", "unconfirmed"],
    ],
  );

  // Mixed AD: A has AD=1 (matched), TLSA has AD=0 (unconfirmed) -> overall unconfirmed.
  dns.setHandler(({ name, type }) => {
    if (name === "club.hns-test." && type === DNS_TYPE_CODES.A) {
      return { ad: true, answers: [{ name, type: "A", value: "203.0.113.10" }] };
    }
    if (name === "_443._tcp.club.hns-test." && type === DNS_TYPE_CODES.TLSA) {
      return { ad: false, answers: [{ name, type: "TLSA", value: `3 1 1 ${SPKI_1}` }] };
    }
    return { rcode: 0, ad: true, answers: [] };
  });
  const mixed = await checkHandshakeRecords(
    EXPECTED,
    { host: dns.host, port: dns.port, timeoutMs: 2000 },
    () => 1811,
  );
  assert.equal(mixed.state, "unconfirmed");
  assert.deepEqual(
    mixed.records.map((r) => [r.type, r.status]),
    [
      ["A", "matched"],
      ["TLSA", "unconfirmed"],
    ],
  );

  // RA=0 referral must fail closed as unavailable (not wrong/not-found).
  dns.setHandler(() => ({ ra: false, ad: true, rcode: 0, answers: [] }));
  const nonRecursive = await checkHandshakeRecords(
    EXPECTED,
    { host: dns.host, port: dns.port, timeoutMs: 2000 },
    () => 1812,
  );
  assert.deepEqual(nonRecursive, { state: "unavailable", checkedAt: 1812 });

  // QR=0 packet (not a response) is rejected by parseDnsResponse and fails closed as unavailable.
  dns.setHandler(({ name, type }) => ({
    qr: false,
    ra: true,
    ad: true,
    answers:
      type === DNS_TYPE_CODES.A
        ? [{ name, type: "A", value: "203.0.113.10" }]
        : [],
  }));
  const notAResponse = await checkHandshakeRecords(
    EXPECTED,
    { host: dns.host, port: dns.port, timeoutMs: 250 },
    () => 1813,
  );
  assert.deepEqual(notAResponse, { state: "unavailable", checkedAt: 1813 });
});

test("absent records (NXDOMAIN / empty answer) are calm not-found, while different or extra records are wrong", async (t) => {
  // Fresh zone: NXDOMAIN for A and TLSA, empty AAAA/CNAME -> calm "not-found", NOT "wrong".
  const dns = await startWireDnsFixture(({ type }) => {
    if (type === DNS_TYPE_CODES.A || type === DNS_TYPE_CODES.TLSA) {
      return { rcode: 3, ad: true, answers: [] };
    }
    return { rcode: 0, ad: true, answers: [] };
  });
  t.after(() => dns.close());

  const absent = await checkHandshakeRecords(
    EXPECTED,
    { host: dns.host, port: dns.port, timeoutMs: 2000 },
    () => 1850,
  );
  assert.equal(absent.state, "not-found");
  assert.deepEqual(
    absent.records.map((r) => [r.type, r.status]),
    [
      ["A", "not-found"],
      ["TLSA", "not-found"],
    ],
  );

  // Empty NOERROR (NODATA) is also calm "not-found".
  dns.setHandler(() => ({ rcode: 0, ad: true, answers: [] }));
  const emptyNoerror = await checkHandshakeRecords(
    EXPECTED,
    { host: dns.host, port: dns.port, timeoutMs: 2000 },
    () => 1851,
  );
  assert.equal(emptyNoerror.state, "not-found");
  assert.deepEqual(
    emptyNoerror.records.map((r) => [r.type, r.status]),
    [
      ["A", "not-found"],
      ["TLSA", "not-found"],
    ],
  );

  // Different TLSA present + extra A, AAAA and CNAME -> mismatch on TLSA, remove on extras, overall wrong.
  dns.setHandler(({ name, type }) => {
    if (name === "club.hns-test." && type === DNS_TYPE_CODES.A) {
      return {
        ad: true,
        answers: [
          { name, type: "A", value: "203.0.113.10" },
          { name, type: "A", value: "198.51.100.7" },
        ],
      };
    }
    if (name === "club.hns-test." && type === DNS_TYPE_CODES.AAAA) {
      return { ad: true, answers: [{ name, type: "AAAA", value: "2001:db8::1" }] };
    }
    if (name === "club.hns-test." && type === DNS_TYPE_CODES.CNAME) {
      return { ad: true, answers: [{ name, type: "CNAME", value: "old.example." }] };
    }
    if (name === "_443._tcp.club.hns-test." && type === DNS_TYPE_CODES.TLSA) {
      return { ad: true, answers: [{ name, type: "TLSA", value: `3 1 1 ${SPKI_OTHER}` }] };
    }
    return { rcode: 0, ad: true, answers: [] };
  });

  const wrong = await checkHandshakeRecords(
    EXPECTED,
    { host: dns.host, port: dns.port, timeoutMs: 2000 },
    () => 1900,
  );
  assert.equal(wrong.state, "wrong");
  assert.deepEqual(wrong.records, [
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
      return { tc: true, ad: true, answers: [] };
    }
    if (name === "club.hns-test." && type === DNS_TYPE_CODES.A) {
      return { ad: true, answers: [{ name, type: "A", value: "203.0.113.10" }] };
    }
    if (name === "_443._tcp.club.hns-test." && type === DNS_TYPE_CODES.TLSA) {
      return { ad: true, answers: [{ name, type: "TLSA", value: `3 1 1 ${SPKI_1}` }] };
    }
    return { rcode: 0, ad: true, answers: [] };
  });
  t.after(() => dns.close());

  const fallback = await checkHandshakeRecords(
    EXPECTED,
    { host: dns.host, port: dns.port, timeoutMs: 2000 },
    () => 2000,
  );
  assert.equal(fallback.state, "matched");
  assert.ok(dns.calls.some((c) => c.transport === "tcp" && c.type === DNS_TYPE_CODES.TLSA));

  // Wrong-owner A answer must be ignored (not matched).
  dns.setHandler(({ name, type }) => {
    if (type === DNS_TYPE_CODES.A) {
      return { ad: true, answers: [{ name: "other.hns-test.", type: "A", value: "203.0.113.10" }] };
    }
    if (name === "_443._tcp.club.hns-test." && type === DNS_TYPE_CODES.TLSA) {
      return { ad: true, answers: [{ name, type: "TLSA", value: `3 1 1 ${SPKI_1}` }] };
    }
    return { rcode: 0, ad: true, answers: [] };
  });
  const wrongOwner = await checkHandshakeRecords(
    EXPECTED,
    { host: dns.host, port: dns.port, timeoutMs: 2000 },
    () => 2001,
  );
  assert.equal(wrongOwner.state, "not-found");
  assert.equal(wrongOwner.records[0]?.status, "not-found");

  // SERVFAIL on any query fails closed as unavailable.
  dns.setHandler(({ type }) =>
    type === DNS_TYPE_CODES.TLSA ? { rcode: 2, ad: true } : { rcode: 0, ad: true, answers: [] },
  );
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

test("parseDnsResponse refuses QR=0, labels over 63 bytes and names over 255 bytes", () => {
  // QR=0 header with matching ID 0x1234.
  const qrZero = new Uint8Array(12);
  new DataView(qrZero.buffer).setUint16(0, 0x1234);
  new DataView(qrZero.buffer).setUint16(2, 0x0180); // QR=0, RD=1, RA=1
  assert.throws(() => parseDnsResponse(qrZero, 0x1234), /QR=0/);

  // Label length 64 (0x40, reserved bits 01) in question name.
  const badLabel = new Uint8Array(12 + 1 + 64 + 1 + 4);
  const badView = new DataView(badLabel.buffer);
  badView.setUint16(0, 0x1234);
  badView.setUint16(2, 0x8180); // QR=1, RD=1, RA=1
  badView.setUint16(4, 1); // QDCOUNT=1
  badLabel[12] = 64;
  badLabel.fill(0x61, 13, 13 + 64);
  badLabel[13 + 64] = 0;
  assert.throws(() => parseDnsResponse(badLabel, 0x1234), /invalid DNS label length 64/);

  // Name longer than 255 wire bytes: four 63-byte labels (4 * 64 + 1 = 257 bytes).
  const tooLongName = new Uint8Array(12 + 257 + 4);
  const longView = new DataView(tooLongName.buffer);
  longView.setUint16(0, 0x1234);
  longView.setUint16(2, 0x8180);
  longView.setUint16(4, 1);
  let offset = 12;
  for (let i = 0; i < 4; i++) {
    tooLongName[offset++] = 63;
    tooLongName.fill(0x61 + i, offset, offset + 63);
    offset += 63;
  }
  tooLongName[offset] = 0;
  assert.throws(() => parseDnsResponse(tooLongName, 0x1234), /exceeds 255 bytes/);
});

test("resolver validation accepts hostnames and long IPv6 forms, refuses malformed hosts/ports, and works over real sockets", async (t) => {
  assert.deepEqual(canonicalizeIpAddress("0:0:0:0:0:0:0:1"), { address: "::1", family: 6 });
  assert.deepEqual(canonicalizeIpAddress("2001:0DB8:0000:0000::0001"), {
    address: "2001:db8::1",
    family: 6,
  });
  assert.equal(validateHandshakeResolver({ host: "localhost", port: 5353 }).host, "localhost");
  assert.equal(
    validateHandshakeResolver({ host: "0:0:0:0:0:0:0:1", port: 5353 }).host,
    "0:0:0:0:0:0:0:1",
  );
  assert.throws(() => validateHandshakeResolver({ host: "", port: 53 }));
  assert.throws(() => validateHandshakeResolver({ host: "bad host", port: 53 }));
  assert.throws(() => validateHandshakeResolver({ host: ":::1", port: 53 }));
  assert.throws(() => validateHandshakeResolver({ host: "[::1]", port: 53 }));
  assert.throws(() => validateHandshakeResolver({ host: "999.999.999.999", port: 53 }));
  assert.throws(() => validateHandshakeResolver({ host: `${"a".repeat(64)}.example`, port: 53 }));
  assert.throws(() => validateHandshakeResolver({ host: "127.0.0.1", port: 0 }));
  assert.throws(() => validateHandshakeResolver({ host: "127.0.0.1", port: 70000 }));

  // Resolver given by hostname ("localhost") works over real UDP+TCP loopback.
  const dnsV4 = await startWireDnsFixture(({ name, type }) => {
    if (name === "club.hns-test." && type === DNS_TYPE_CODES.A) {
      return { ad: true, answers: [{ name, type: "A", value: "203.0.113.10" }] };
    }
    if (name === "_443._tcp.club.hns-test." && type === DNS_TYPE_CODES.TLSA) {
      return { ad: true, answers: [{ name, type: "TLSA", value: `3 1 1 ${SPKI_1}` }] };
    }
    return { rcode: 0, ad: true, answers: [] };
  });
  t.after(() => dnsV4.close());
  const byName = await checkHandshakeRecords(
    EXPECTED,
    { host: "localhost", port: dnsV4.port, timeoutMs: 2000 },
    () => 2100,
  );
  assert.equal(byName.state, "matched");

  // Resolver given in long IPv6 form ("0:0:0:0:0:0:0:1") works over real IPv6 UDP+TCP loopback.
  let dnsV6: Awaited<ReturnType<typeof startWireDnsFixture>> | undefined;
  try {
    dnsV6 = await startWireDnsFixture(
      ({ name, type }) => {
        if (name === "club.hns-test." && type === DNS_TYPE_CODES.A) {
          return { ad: true, answers: [{ name, type: "A", value: "203.0.113.10" }] };
        }
        if (name === "_443._tcp.club.hns-test." && type === DNS_TYPE_CODES.TLSA) {
          return { ad: true, answers: [{ name, type: "TLSA", value: `3 1 1 ${SPKI_1}` }] };
        }
        return { rcode: 0, ad: true, answers: [] };
      },
      { bindHost: "::1" },
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "EADDRNOTAVAIL" && code !== "EAFNOSUPPORT") throw err;
  }
  if (dnsV6) {
    t.after(() => dnsV6!.close());
    const byLongIpv6 = await checkHandshakeRecords(
      EXPECTED,
      { host: "0:0:0:0:0:0:0:1", port: dnsV6.port, timeoutMs: 2000 },
      () => 2101,
    );
    assert.equal(byLongIpv6.state, "matched");
  }
});

test("Copy all excludes Remove rows, preserves order and writes FQDNs with trailing dots", () => {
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
      { type: "TLSA", at: "_443._tcp.club.hns-test.", value: `3 1 1 ${SPKI_1}`, status: "mismatch" },
      { type: "AAAA", at: "club.hns-test", value: "2001:db8::1", status: "remove" },
    ]),
    `club.hns-test. A 203.0.113.10\n_443._tcp.club.hns-test. TLSA 3 1 1 ${SPKI_1}`,
  );
  assert.equal(formatHandshakeDisplayValue(`3 1 1 ${SPKI_1}`), "3 1 1 4d4d4d4d…4d4d4d4d");
  assert.equal(formatHandshakeDisplayValue("203.0.113.10"), "203.0.113.10");
  assert.equal(formatHandshakeDisplayValue("ns1.boys. 192.0.2.1"), "ns1.boys. 192.0.2.1");
});
