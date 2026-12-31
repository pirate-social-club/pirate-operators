import assert from "node:assert/strict";
import test from "node:test";
import { CID } from "multiformats/cid";
import { base36 } from "multiformats/bases/base36";
import { base58btc } from "multiformats/bases/base58";
import { create as createDigest } from "multiformats/hashes/digest";
import { sha256 } from "viem";
import {
  publishEnsListener,
  republishEnsListener,
  type PublishEnsListenerInput,
  type RepublishEnsListenerInput,
} from "../apps/community-wizard/server/ens-listener.ts";
import { filebaseMissing, filebaseUnresolved } from "./fixtures/filebase-pin-ls.ts";
import { largeBucket } from "./fixtures/large-bucket.ts";

function makeKey(seedByte: number) {
  const pubkeyProto = new Uint8Array(36);
  pubkeyProto.set([0x08, 0x01, 0x12, 0x20], 0);
  pubkeyProto.fill(seedByte, 4);
  const digest = createDigest(0x00, pubkeyProto);
  return {
    ipns: CID.createV1(0x72, digest).toString(base36),
    peerId: base58btc.baseEncode(digest.bytes),
  };
}

function makeRsaKey(seedByte: number) {
  const hash = new Uint8Array(32).fill(seedByte);
  const digest = createDigest(0x12, hash);
  return {
    ipns: CID.createV1(0x72, digest).toString(base36),
    peerId: base58btc.baseEncode(digest.bytes),
  };
}

function makeDagPbCid(seedByte: number): string {
  const hash = new Uint8Array(32).fill(seedByte);
  return CID.createV1(0x70, createDigest(0x12, hash)).toString();
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const reqUrl = (input: RequestInfo | URL) =>
  typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

const CAR_BYTES = new TextEncoder().encode("mock-car-archive-v1");
const CAR_SHA256 = sha256(CAR_BYTES).slice(2); // lowercase 64-hex without 0x (car.ts format)
const ROOT_CID = makeDagPbCid(0x33); // DAG-PB CIDv1 bafybei...
const OTHER_CID = makeDagPbCid(0x44);
const KEY_A = makeKey(0x11);
const KEY_B = makeKey(0x22);
const RSA_KEY = makeRsaKey(0x55);
const TOKEN = "fb-secret-token-9f8e7d6c5b4a";

function baseInput(
  overrides: Partial<PublishEnsListenerInput> = {},
): PublishEnsListenerInput {
  return {
    token: TOKEN,
    car: Uint8Array.from(CAR_BYTES),
    carSha256: CAR_SHA256,
    rootCid: ROOT_CID,
    keyLabel: "pirate-ens",
    allowCreate: false,
    ...overrides,
  };
}

function filebaseImportNdjson(rootCid: string, blockBytes: number): Response {
  const body =
    `${JSON.stringify({ Root: { Cid: { "/": rootCid }, PinErrorMsg: "" } })}\n` +
    `${JSON.stringify({ Stats: { BlockBytesCount: blockBytes, BlockCount: 2 } })}\n`;
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("publishEnsListener rejects invalid inputs before making any HTTP call", async () => {
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls += 1;
    throw new Error("unexpected fetch");
  };

  const badIdentityLen = CID.createV1(0x72, createDigest(0x00, new Uint8Array(32).fill(0x11))).toString(base36);
  const badIdentityPrefixBytes = new Uint8Array(36).fill(0x11);
  badIdentityPrefixBytes.set([0x08, 0x02, 0x12, 0x20], 0);
  const badIdentityPrefix = CID.createV1(0x72, createDigest(0x00, badIdentityPrefixBytes)).toString(base36);
  const badSha256Len = CID.createV1(0x72, createDigest(0x12, new Uint8Array(31).fill(0x11))).toString(base36);
  const badHashCodec = CID.createV1(0x72, createDigest(0x13, new Uint8Array(64).fill(0x11))).toString(base36);

  const cases: Array<[Partial<PublishEnsListenerInput>, RegExp]> = [
    [{ token: "bad token" }, /ens_filebase_token_invalid/],
    [{ car: new Uint8Array(0) }, /ens_car_empty/],
    [{ carSha256: "00".repeat(32) }, /ens_car_sha256_mismatch/],
    [{ rootCid: `/ipfs/${ROOT_CID}` }, /ens_root_cid_invalid/],
    [{ keyLabel: "self" }, /ens_key_label_invalid/],
    [{ expectedIpns: `/ipns/${KEY_A.ipns}` }, /ens_ipns_invalid/],
    [{ expectedIpns: KEY_A.peerId }, /ens_ipns_invalid/],
    [{ expectedIpns: RSA_KEY.peerId }, /ens_ipns_invalid/],
    [{ expectedIpns: badIdentityLen }, /ens_ipns_invalid/],
    [{ expectedIpns: badIdentityPrefix }, /ens_ipns_invalid/],
    [{ expectedIpns: badSha256Len }, /ens_ipns_invalid/],
    [{ expectedIpns: badHashCodec }, /ens_ipns_invalid/],
  ];

  for (const [override, pattern] of cases) {
    await assert.rejects(
      () => publishEnsListener(baseInput({ ...override, fetcher })),
      pattern,
    );
  }
  assert.equal(calls, 0);
});

test("publishEnsListener canonicalizes 12D3 peer IDs, snapshots CAR bytes, verifies pin, and publishes", async () => {
  const seen: string[] = [];
  let pinned = false;
  let uploadedBytes: Uint8Array | undefined;
  const mutableCar = Uint8Array.from(CAR_BYTES);

  const fetcher: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    assert.equal(url.origin, "https://rpc.filebase.io");
    assert.equal(req.method, "POST");
    assert.equal(req.headers.get("authorization"), `Bearer ${TOKEN}`);
    assert.equal(req.redirect, "manual");
    seen.push(`${url.pathname}${url.search}`);

    if (url.pathname === "/api/v0/key/list") {
      assert.equal(url.search, "");
      // Mutate caller buffer mid-flight to verify snapshot protection.
      mutableCar.fill(0xff);
      return json({
        Keys: [
          { Name: "self", Id: KEY_B.peerId },
          { Name: "pirate-ens", Id: KEY_A.peerId },
        ],
      });
    }

    if (url.pathname === "/api/v0/pin/ls") {
      assert.equal(url.search, `?arg=${encodeURIComponent(ROOT_CID)}`);
      assert.equal(url.searchParams.has("type"), false);
      if (!pinned) {
        return filebaseMissing(ROOT_CID);
      }
      return json({ Keys: { [ROOT_CID]: { Type: "recursive" } } });
    }

    if (url.pathname === "/api/v0/dag/import") {
      assert.equal(url.search, "?pin-roots=true");
      const form = await req.formData();
      const file = form.get("file");
      assert.ok(file instanceof Blob);
      uploadedBytes = new Uint8Array(await file.arrayBuffer());
      pinned = true;
      return filebaseImportNdjson(ROOT_CID, uploadedBytes.byteLength);
    }

    if (url.pathname === "/api/v0/name/publish") {
      assert.equal(url.searchParams.get("arg"), `/ipfs/${ROOT_CID}`);
      assert.equal(url.searchParams.get("key"), "pirate-ens");
      assert.equal(url.searchParams.get("validity"), "168h");
      assert.equal(url.searchParams.has("ipns-base"), false);
      return json({ Name: KEY_A.peerId, Value: `/ipfs/${ROOT_CID}` });
    }

    if (url.pathname === "/api/v0/name/resolve") {
      assert.equal(url.searchParams.get("arg"), `/ipns/${KEY_A.ipns}`);
      assert.equal(url.searchParams.get("nocache"), "true");
      return json({ Path: `/ipfs/${ROOT_CID}` });
    }

    throw new Error(`unexpected ${url.pathname}`);
  };

  assert.ok(ROOT_CID.startsWith("bafybei"));
  assert.ok(KEY_A.peerId.startsWith("12D3KooW"));

  const result = await publishEnsListener(
    baseInput({
      car: mutableCar,
      expectedIpns: KEY_A.ipns,
      fetcher,
    }),
  );

  assert.deepEqual(result, { ipns: KEY_A.ipns, rootCid: ROOT_CID });
  assert.deepEqual(uploadedBytes, CAR_BYTES);
  assert.equal(seen.some((p) => p.startsWith("/api/v0/key/gen")), false);
  assert.equal(seen.filter((p) => p.startsWith("/api/v0/pin/ls")).length, 2);
});

test("publishEnsListener fails closed on absent or mismatched expectedIpns even with allowCreate", async () => {
  let writes = 0;

  for (const [keys, pattern] of [
    [[{ Name: "self", Id: KEY_B.peerId }], /ens_key_missing/],
    [[{ Name: "pirate-ens", Id: KEY_B.peerId }], /ens_key_mismatch/],
  ] as const) {
    await assert.rejects(
      () =>
        publishEnsListener(
          baseInput({
            expectedIpns: KEY_A.ipns,
            allowCreate: true,
            fetcher: async (input) => {
              const path = new URL(reqUrl(input)).pathname;
              if (path === "/api/v0/key/list") return json({ Keys: keys });
              writes += 1;
              throw new Error(`unexpected ${path}`);
            },
          }),
        ),
      pattern,
    );
  }
  assert.equal(writes, 0);
});

test("publishEnsListener gates key creation on allowCreate and recovers lost replies via reads", async () => {
  await assert.rejects(
    () =>
      publishEnsListener(
        baseInput({
          keyLabel: "pirate-new",
          allowCreate: false,
          fetcher: async () => json({ Keys: [] }),
        }),
      ),
    /ens_key_create_not_allowed/,
  );

  let keyCreated = false;
  let pinned = false;
  let published = false;
  const counts = { gen: 0, import: 0, publish: 0 };

  const result = await publishEnsListener(
    baseInput({
      keyLabel: "pirate-new",
      allowCreate: true,
      fetcher: async (input) => {
        const url = new URL(reqUrl(input));
        if (url.pathname === "/api/v0/key/list") {
          return json({ Keys: keyCreated ? [{ Name: "pirate-new", Id: KEY_A.peerId }] : [] });
        }
        if (url.pathname === "/api/v0/key/gen") {
          assert.equal(url.search, "?arg=pirate-new");
          counts.gen += 1;
          keyCreated = true;
          throw new Error(`socket drop ${TOKEN}`);
        }
        if (url.pathname === "/api/v0/pin/ls") {
          return pinned
            ? json({ Keys: { [ROOT_CID]: { Type: "recursive" } } })
            : filebaseMissing(ROOT_CID);
        }
        if (url.pathname === "/api/v0/dag/import") {
          counts.import += 1;
          pinned = true;
          return new Response("gateway timeout", { status: 504 });
        }
        if (url.pathname === "/api/v0/name/publish") {
          counts.publish += 1;
          published = true;
          throw new Error("connection reset");
        }
        if (url.pathname === "/api/v0/name/resolve") {
          assert.equal(published, true);
          return json({ Path: `/ipfs/${ROOT_CID}` });
        }
        throw new Error(`unexpected ${url.pathname}`);
      },
    }),
  );

  assert.deepEqual(result, { ipns: KEY_A.ipns, rootCid: ROOT_CID });
  assert.deepEqual(counts, { gen: 1, import: 1, publish: 1 });
});

test("publishEnsListener skips dag/import when already pinned and rejects mismatched import root", async () => {
  let importCalls = 0;

  const alreadyPinned = await publishEnsListener(
    baseInput({
      expectedIpns: KEY_A.ipns,
      fetcher: async (input) => {
        const path = new URL(reqUrl(input)).pathname;
        if (path === "/api/v0/key/list") return json({ Keys: [{ Name: "pirate-ens", Id: KEY_A.ipns }] });
        if (path === "/api/v0/pin/ls") return json({ Keys: { [ROOT_CID]: { Type: "recursive" } } });
        if (path === "/api/v0/dag/import") {
          importCalls += 1;
          throw new Error("must not re-upload");
        }
        if (path === "/api/v0/name/publish") return json({ Name: KEY_A.ipns, Value: `/ipfs/${ROOT_CID}` });
        if (path === "/api/v0/name/resolve") return json({ Path: `/ipfs/${ROOT_CID}` });
        throw new Error(`unexpected ${path}`);
      },
    }),
  );
  assert.deepEqual(alreadyPinned, { ipns: KEY_A.ipns, rootCid: ROOT_CID });
  assert.equal(importCalls, 0);

  await assert.rejects(
    () =>
      publishEnsListener(
        baseInput({
          expectedIpns: KEY_A.ipns,
          fetcher: async (input) => {
            const path = new URL(reqUrl(input)).pathname;
            if (path === "/api/v0/key/list") return json({ Keys: [{ Name: "pirate-ens", Id: KEY_A.ipns }] });
            if (path === "/api/v0/pin/ls") return filebaseMissing(ROOT_CID);
            if (path === "/api/v0/dag/import") return filebaseImportNdjson(OTHER_CID, CAR_BYTES.byteLength);
            throw new Error(`unexpected ${path}`);
          },
        }),
      ),
    /ens_dag_import_root_mismatch/,
  );
});

test("publishEnsListener blocks redirects and never leaks bearer tokens", async () => {
  await assert.rejects(
    () =>
      publishEnsListener(
        baseInput({
          fetcher: async () =>
            new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } }),
        }),
      ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /ens_filebase_redirect_blocked/);
      assert.equal(err.message.includes(TOKEN), false);
      assert.equal(err.message.includes("evil.example"), false);
      return true;
    },
  );

  await assert.rejects(
    () =>
      publishEnsListener(
        baseInput({
          fetcher: async () => new Response(`unauthorized ${TOKEN}`, { status: 401 }),
        }),
      ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /ens_filebase_auth_failed/);
      assert.equal(err.message.includes(TOKEN), false);
      return true;
    },
  );
});

test("publishEnsListener accepts RSA Qm peer IDs and canonical k2k4 IPNS", async () => {
  assert.ok(RSA_KEY.peerId.startsWith("Qm"));
  assert.ok(RSA_KEY.ipns.startsWith("k2k4"));

  const result = await publishEnsListener(
    baseInput({
      expectedIpns: RSA_KEY.ipns,
      fetcher: async (input) => {
        const url = new URL(reqUrl(input));
        if (url.pathname === "/api/v0/key/list") {
          return json({ Keys: [{ Name: "pirate-ens", Id: RSA_KEY.peerId }] });
        }
        if (url.pathname === "/api/v0/pin/ls") {
          assert.equal(url.search, `?arg=${encodeURIComponent(ROOT_CID)}`);
          return json({ Keys: { [ROOT_CID]: { Type: "recursive" } } });
        }
        if (url.pathname === "/api/v0/name/publish") {
          return json({ Name: RSA_KEY.peerId, Value: `/ipfs/${ROOT_CID}` });
        }
        if (url.pathname === "/api/v0/name/resolve") {
          assert.equal(url.searchParams.get("arg"), `/ipns/${RSA_KEY.ipns}`);
          return json({ Path: `/ipfs/${ROOT_CID}` });
        }
        throw new Error(`unexpected ${url.pathname}`);
      },
    }),
  );

  assert.deepEqual(result, { ipns: RSA_KEY.ipns, rootCid: ROOT_CID });
});

test("publishEnsListener refuses implicit preexisting key adoption when expectedIpns is omitted", async () => {
  let writes = 0;

  for (const allowCreate of [false, true]) {
    await assert.rejects(
      () =>
        publishEnsListener(
          baseInput({
            allowCreate,
            fetcher: async (input) => {
              const path = new URL(reqUrl(input)).pathname;
              if (path === "/api/v0/key/list") {
                return json({ Keys: [{ Name: "pirate-ens", Id: KEY_A.peerId }] });
              }
              writes += 1;
              throw new Error(`unexpected ${path}`);
            },
          }),
        ),
      /ens_key_label_occupied/,
    );
  }
  assert.equal(writes, 0);
});

test("setup and renewal of the .eth page go on when one file is answered with a list of 20,000 others", async () => {
  let pinned = false, published = 0, list = () => largeBucket([ROOT_CID]);
  const fetcher: typeof fetch = async (input) => {
    const { pathname } = new URL(reqUrl(input));
    if (pathname === "/api/v0/key/list") return json({ Keys: [{ Name: "pirate-ens", Id: KEY_A.ipns }] });
    if (pathname === "/api/v0/pin/ls")
      return pinned ? list() : filebaseMissing(ROOT_CID);
    if (pathname === "/api/v0/dag/import") {
      pinned = true;
      return filebaseImportNdjson(ROOT_CID, CAR_BYTES.byteLength);
    }
    if (pathname === "/api/v0/name/resolve") return json({ Path: `/ipfs/${ROOT_CID}` });
    if (pathname === "/api/v0/name/publish") {
      published++;
      return json({ Name: KEY_A.ipns, Value: `/ipfs/${ROOT_CID}` });
    }
    throw new Error(`unexpected ${pathname}`);
  };
  const result = { ipns: KEY_A.ipns, rootCid: ROOT_CID };
  assert.deepEqual(await publishEnsListener(baseInput({ expectedIpns: KEY_A.ipns, fetcher })), result);
  assert.deepEqual(await republishEnsListener(baseRepublishInput({ fetcher })), result);
  assert.equal(published, 2);

  // A long list without the page, or one that is cut off, still proves nothing.
  for (const other of [() => largeBucket([OTHER_CID]), () => largeBucket([], 40)]) {
    list = other;
    await assert.rejects(republishEnsListener(baseRepublishInput({ fetcher })), /ens_filebase_invalid_response/);
  }
  assert.equal(published, 2);
});

test("publishEnsListener rejects generic 404/500 and malformed 200 on pin/ls, requiring explicit not-pinned", async () => {
  let importCalls = 0;

  const badResponses: Array<[() => Response, RegExp]> = [
    [() => new Response("Not Found", { status: 404 }), /ens_filebase_unavailable/],
    [() => json({ Message: "endpoint not found" }, 404), /ens_filebase_unavailable/],
    [() => new Response("Internal Server Error", { status: 500 }), /ens_filebase_unavailable/],
    [() => json({ Message: "backend timeout", Code: 0, Type: "error" }, 500), /ens_filebase_unavailable/],
    [() => json({}), /ens_filebase_invalid_response/],
    [() => json({ Keys: null }), /ens_filebase_invalid_response/],
    [() => json({ Keys: {} }), /ens_filebase_invalid_response/],
    [() => json({ Keys: { [OTHER_CID]: { Type: "recursive" } } }), /ens_filebase_invalid_response/],
    [() => json({ Keys: { [ROOT_CID]: { Type: "bogus" } } }), /ens_filebase_invalid_response/],
  ];

  for (const [makeRes, pattern] of badResponses) {
    await assert.rejects(
      () =>
        publishEnsListener(
          baseInput({
            expectedIpns: KEY_A.ipns,
            fetcher: async (input) => {
              const url = new URL(reqUrl(input));
              if (url.pathname === "/api/v0/key/list") {
                return json({ Keys: [{ Name: "pirate-ens", Id: KEY_A.ipns }] });
              }
              if (url.pathname === "/api/v0/pin/ls") {
                assert.equal(url.search, `?arg=${encodeURIComponent(ROOT_CID)}`);
                return makeRes();
              }
              if (url.pathname === "/api/v0/dag/import") {
                importCalls += 1;
                throw new Error("must not upload after invalid pin/ls");
              }
              throw new Error(`unexpected ${url.pathname}`);
            },
          }),
        ),
      pattern,
    );
  }
  assert.equal(importCalls, 0);

  // Non-recursive pin (direct) must not be accepted as recursively pinned.
  await assert.rejects(
    () =>
      publishEnsListener(
        baseInput({
          expectedIpns: KEY_A.ipns,
          fetcher: async (input) => {
            const path = new URL(reqUrl(input)).pathname;
            if (path === "/api/v0/key/list") {
              return json({ Keys: [{ Name: "pirate-ens", Id: KEY_A.ipns }] });
            }
            if (path === "/api/v0/pin/ls") {
              return json({ Keys: { [ROOT_CID]: { Type: "direct" } } });
            }
            if (path === "/api/v0/dag/import") {
              return filebaseImportNdjson(ROOT_CID, CAR_BYTES.byteLength);
            }
            throw new Error(`unexpected ${path}`);
          },
        }),
      ),
    /ens_pin_not_retained/,
  );
});

test("publishEnsListener rejects dag/import streamed error even after root", async () => {
  let publishCalls = 0;
  let pinChecks = 0;

  await assert.rejects(
    () =>
      publishEnsListener(
        baseInput({
          expectedIpns: KEY_A.ipns,
          fetcher: async (input) => {
            const path = new URL(reqUrl(input)).pathname;
            if (path === "/api/v0/key/list") {
              return json({ Keys: [{ Name: "pirate-ens", Id: KEY_A.ipns }] });
            }
            if (path === "/api/v0/pin/ls") {
              pinChecks += 1;
              if (pinChecks === 1) {
                return filebaseMissing(ROOT_CID);
              }
              return json({ Keys: { [ROOT_CID]: { Type: "recursive" } } });
            }
            if (path === "/api/v0/dag/import") {
              const body =
                `${JSON.stringify({ Root: { Cid: { "/": ROOT_CID }, PinErrorMsg: "" } })}\n` +
                `${JSON.stringify({ Message: "streamed pin write failed", Code: 0, Type: "error" })}\n`;
              return new Response(body, {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            if (path === "/api/v0/name/publish") {
              publishCalls += 1;
              throw new Error("must not publish after streamed dag/import error");
            }
            throw new Error(`unexpected ${path}`);
          },
        }),
      ),
    /ens_dag_import_failed/,
  );

  assert.equal(publishCalls, 0);
});

test("publishEnsListener rechecks key identity before name/publish to detect rotation during import", async () => {
  for (const [secondListKeys, pattern] of [
    [[{ Name: "pirate-ens", Id: KEY_B.peerId }], /ens_key_mismatch/],
    [[], /ens_key_missing/],
  ] as const) {
    let listCalls = 0;
    let publishCalls = 0;

    await assert.rejects(
      () =>
        publishEnsListener(
          baseInput({
            expectedIpns: KEY_A.ipns,
            fetcher: async (input) => {
              const path = new URL(reqUrl(input)).pathname;
              if (path === "/api/v0/key/list") {
                listCalls += 1;
                if (listCalls === 1) {
                  return json({ Keys: [{ Name: "pirate-ens", Id: KEY_A.peerId }] });
                }
                return json({ Keys: secondListKeys });
              }
              if (path === "/api/v0/pin/ls") {
                return json({ Keys: { [ROOT_CID]: { Type: "recursive" } } });
              }
              if (path === "/api/v0/name/publish") {
                publishCalls += 1;
                throw new Error("must not publish after key rotation");
              }
              throw new Error(`unexpected ${path}`);
            },
          }),
        ),
      pattern,
    );

    assert.equal(listCalls, 2);
    assert.equal(publishCalls, 0);
  }
});

function baseRepublishInput(
  overrides: Partial<RepublishEnsListenerInput> = {},
): RepublishEnsListenerInput {
  return {
    token: TOKEN,
    rootCid: ROOT_CID,
    keyLabel: "pirate-ens",
    expectedIpns: KEY_A.ipns,
    ...overrides,
  };
}

test("republishEnsListener verifies key identity, recursive pin, and target, republishes with 168h validity, and reads back uncached", async () => {
  const seen: string[] = [];
  let resolveCalls = 0;

  const result = await republishEnsListener(
    baseRepublishInput({
      fetcher: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        assert.equal(url.origin, "https://rpc.filebase.io");
        assert.equal(req.method, "POST");
        assert.equal(req.headers.get("authorization"), `Bearer ${TOKEN}`);
        assert.equal(req.redirect, "manual");
        seen.push(`${url.pathname}${url.search}`);

        if (url.pathname === "/api/v0/key/list") {
          return json({ Keys: [{ Name: "pirate-ens", Id: KEY_A.peerId }] });
        }
        if (url.pathname === "/api/v0/pin/ls") {
          assert.equal(url.search, `?arg=${encodeURIComponent(ROOT_CID)}`);
          return json({ Keys: { [ROOT_CID]: { Type: "recursive" } } });
        }
        if (url.pathname === "/api/v0/name/resolve") {
          resolveCalls += 1;
          assert.equal(url.searchParams.get("arg"), `/ipns/${KEY_A.ipns}`);
          assert.equal(url.searchParams.get("nocache"), "true");
          return json({ Path: `/ipfs/${ROOT_CID}` });
        }
        if (url.pathname === "/api/v0/name/publish") {
          assert.equal(url.searchParams.get("arg"), `/ipfs/${ROOT_CID}`);
          assert.equal(url.searchParams.get("key"), "pirate-ens");
          assert.equal(url.searchParams.get("validity"), "168h");
          assert.equal(url.searchParams.has("lifetime"), false);
          assert.equal(url.searchParams.has("ttl"), false);
          return json({ Name: KEY_A.peerId, Value: `/ipfs/${ROOT_CID}` });
        }
        throw new Error(`unexpected ${url.pathname}`);
      },
    }),
  );

  assert.deepEqual(result, { ipns: KEY_A.ipns, rootCid: ROOT_CID });
  assert.equal(resolveCalls, 2);
  assert.equal(seen.some((p) => p.startsWith("/api/v0/key/gen")), false);
  assert.equal(seen.some((p) => p.startsWith("/api/v0/dag/import")), false);
});

test("republishEnsListener allows catch-up republish when IPNS record expired, but rejects changed targets, missing pin, or missing/mismatched key", async () => {
  // 1. Each renewal must distinguish a timeout from an explicit unresolved reply.
  let resolutions = 0;
  let reservations = 0;
  let writes = 0;
  let readbacks = 0;
  const renew = (unresolved: Response) => republishEnsListener(
    baseRepublishInput({
      beforePublish: async () => { reservations += 1; },
      fetcher: async (input) => {
        const url = new URL(reqUrl(input));
        if (url.pathname === "/api/v0/key/list") {
          return json({ Keys: [{ Name: "pirate-ens", Id: KEY_A.ipns }] });
        }
        if (url.pathname === "/api/v0/pin/ls") {
          return json({ Keys: { [ROOT_CID]: { Type: "recursive" } } });
        }
        if (url.pathname === "/api/v0/name/resolve") {
          if (writes === 0) {
            resolutions += 1;
            return unresolved;
          }
          readbacks += 1;
          return json({ Path: `/ipfs/${ROOT_CID}` });
        }
        writes += 1;
        if (url.pathname === "/api/v0/name/publish") {
          assert.equal(url.searchParams.get("validity"), "168h");
          assert.equal(url.searchParams.has("lifetime"), false);
          assert.equal(url.searchParams.has("ttl"), false);
          return json({ Name: KEY_A.ipns, Value: `/ipfs/${ROOT_CID}` });
        }
        throw new Error(`unexpected ${url.pathname}`);
      },
    }),
  );

  const timeout = () => json({ Message: "could not resolve name: timeout", Type: "error" }, 500);
  const failures = [
    timeout(),
    timeout(),
    json({ Message: "Could not resolve name: upstream timed out", Type: "error" }, 404),
  ];
  for (const failure of failures) {
    await assert.rejects(renew(failure), /ens_filebase_unavailable/);
    assert.equal(reservations, 0);
    assert.equal(writes, 0);
  }
  assert.equal(resolutions, failures.length);

  const caughtUp = await renew(filebaseUnresolved());
  assert.deepEqual(caughtUp, { ipns: KEY_A.ipns, rootCid: ROOT_CID });
  assert.equal(writes, 1);
  assert.equal(readbacks, 1);

  // 2. Rejects changed IPNS target, missing/non-recursive pin, and missing/mismatched key without calling name/publish.
  const cases: Array<{
    name: string;
    keys: Array<{ Name: string; Id: string }>;
    pinResponse: Response;
    resolveResponse?: Response;
    pattern: RegExp;
  }> = [
    {
      name: "missing key",
      keys: [],
      pinResponse: json({ Keys: { [ROOT_CID]: { Type: "recursive" } } }),
      pattern: /ens_key_missing/,
    },
    {
      name: "mismatched key",
      keys: [{ Name: "pirate-ens", Id: KEY_B.peerId }],
      pinResponse: json({ Keys: { [ROOT_CID]: { Type: "recursive" } } }),
      pattern: /ens_key_mismatch/,
    },
    {
      name: "missing pin",
      keys: [{ Name: "pirate-ens", Id: KEY_A.ipns }],
      pinResponse: filebaseMissing(ROOT_CID),
      pattern: /ens_pin_not_retained/,
    },
    {
      name: "direct-only pin",
      keys: [{ Name: "pirate-ens", Id: KEY_A.ipns }],
      pinResponse: json({ Keys: { [ROOT_CID]: { Type: "direct" } } }),
      pattern: /ens_pin_not_retained/,
    },
    {
      name: "changed IPNS target",
      keys: [{ Name: "pirate-ens", Id: KEY_A.ipns }],
      pinResponse: json({ Keys: { [ROOT_CID]: { Type: "recursive" } } }),
      resolveResponse: json({ Path: `/ipfs/${OTHER_CID}` }),
      pattern: /ens_ipns_target_changed/,
    },
    {
      name: "unrelated endpoint not found on resolve",
      keys: [{ Name: "pirate-ens", Id: KEY_A.ipns }],
      pinResponse: json({ Keys: { [ROOT_CID]: { Type: "recursive" } } }),
      resolveResponse: json({ Message: "endpoint not found", Type: "error" }, 404),
      pattern: /ens_filebase_unavailable/,
    },
    {
      name: "unrelated token expired on resolve",
      keys: [{ Name: "pirate-ens", Id: KEY_A.ipns }],
      pinResponse: json({ Keys: { [ROOT_CID]: { Type: "recursive" } } }),
      resolveResponse: json({ Message: "token expired", Type: "error" }, 500),
      pattern: /ens_filebase_unavailable/,
    },
  ];

  for (const item of cases) {
    let writeCalls = 0;
    await assert.rejects(
      () =>
        republishEnsListener(
          baseRepublishInput({
            fetcher: async (input) => {
              const path = new URL(reqUrl(input)).pathname;
              if (path === "/api/v0/key/list") return json({ Keys: item.keys });
              if (path === "/api/v0/pin/ls") return item.pinResponse.clone();
              if (path === "/api/v0/name/resolve" && item.resolveResponse) {
                return item.resolveResponse.clone();
              }
              writeCalls += 1;
              throw new Error(`unexpected write ${path} in ${item.name}`);
            },
          }),
        ),
      item.pattern,
    );
    assert.equal(writeCalls, 0, `${item.name} must not call write endpoints`);
  }
});

test("republishEnsListener does NOT treat lost name/publish reply plus unchanged resolution as proof of new validity", async () => {
  for (const publishFailure of [
    () => {
      throw new Error(`socket reset ${TOKEN}`);
    },
    () => new Response("gateway timeout", { status: 504 }),
  ]) {
    await assert.rejects(
      () =>
        republishEnsListener(
          baseRepublishInput({
            fetcher: async (input) => {
              const path = new URL(reqUrl(input)).pathname;
              if (path === "/api/v0/key/list") {
                return json({ Keys: [{ Name: "pirate-ens", Id: KEY_A.ipns }] });
              }
              if (path === "/api/v0/pin/ls") {
                return json({ Keys: { [ROOT_CID]: { Type: "recursive" } } });
              }
              if (path === "/api/v0/name/resolve") {
                return json({ Path: `/ipfs/${ROOT_CID}` });
              }
              if (path === "/api/v0/name/publish") {
                return publishFailure();
              }
              throw new Error(`unexpected ${path}`);
            },
          }),
        ),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /ens_ipns_publish_failed/);
        assert.equal(err.message.includes(TOKEN), false);
        return true;
      },
    );
  }
});

test("publishEnsListener awaits onKeyCreated after key/gen or lost-reply recovery before pin/publish, enabling retry without lockout", async () => {
  // 1. Direct key/gen success -> onKeyCreated runs before pin/ls & dag/import; transient dag/import failure allows retry with expectedIpns.
  let keyExists = false;
  let pinned = false;
  let failImport = true;
  let genCalls = 0;
  const events: string[] = [];
  let recordedIpns: string | undefined;

  const fetcher: typeof fetch = async (input) => {
    const url = new URL(reqUrl(input));
    if (url.pathname === "/api/v0/key/list") {
      return json({ Keys: keyExists ? [{ Name: "pirate-new", Id: KEY_A.peerId }] : [] });
    }
    if (url.pathname === "/api/v0/key/gen") {
      genCalls += 1;
      keyExists = true;
      events.push("key/gen");
      return json({ Name: "pirate-new", Id: KEY_A.peerId });
    }
    if (url.pathname === "/api/v0/pin/ls") {
      events.push("pin/ls");
      return pinned
        ? json({ Keys: { [ROOT_CID]: { Type: "recursive" } } })
        : filebaseMissing(ROOT_CID);
    }
    if (url.pathname === "/api/v0/dag/import") {
      events.push("dag/import");
      if (failImport) {
        return new Response("gateway timeout", { status: 504 });
      }
      pinned = true;
      return filebaseImportNdjson(ROOT_CID, CAR_BYTES.byteLength);
    }
    if (url.pathname === "/api/v0/name/publish") {
      events.push("name/publish");
      return json({ Name: KEY_A.peerId, Value: `/ipfs/${ROOT_CID}` });
    }
    if (url.pathname === "/api/v0/name/resolve") {
      return json({ Path: `/ipfs/${ROOT_CID}` });
    }
    throw new Error(`unexpected ${url.pathname}`);
  };

  await assert.rejects(
    () =>
      publishEnsListener(
        baseInput({
          keyLabel: "pirate-new",
          allowCreate: true,
          onKeyCreated: async (ipns) => {
            events.push(`onKeyCreated:${ipns}`);
            recordedIpns = ipns;
          },
          fetcher,
        }),
      ),
    /ens_dag_import_failed/,
  );

  assert.equal(recordedIpns, KEY_A.ipns);
  assert.equal(genCalls, 1);
  assert.ok(events.indexOf(`onKeyCreated:${KEY_A.ipns}`) > events.indexOf("key/gen"));
  assert.ok(events.indexOf(`onKeyCreated:${KEY_A.ipns}`) < events.indexOf("pin/ls"));

  // Retry pinned to recordedIpns with allowCreate=false succeeds and does not re-trigger onKeyCreated.
  failImport = false;
  let retryCreatedCalled = false;
  const retried = await publishEnsListener(
    baseInput({
      keyLabel: "pirate-new",
      expectedIpns: recordedIpns,
      allowCreate: false,
      onKeyCreated: () => {
        retryCreatedCalled = true;
      },
      fetcher,
    }),
  );
  assert.deepEqual(retried, { ipns: KEY_A.ipns, rootCid: ROOT_CID });
  assert.equal(genCalls, 1);
  assert.equal(retryCreatedCalled, false);

  // 2. Lost key/gen reply recovered via key/list also invokes onKeyCreated before pin/ls.
  let recoveredKeyExists = false;
  const recoveredEvents: string[] = [];
  await assert.rejects(
    () =>
      publishEnsListener(
        baseInput({
          keyLabel: "pirate-lost",
          allowCreate: true,
          onKeyCreated: async (ipns) => {
            recoveredEvents.push(`onKeyCreated:${ipns}`);
          },
          fetcher: async (input) => {
            const url = new URL(reqUrl(input));
            if (url.pathname === "/api/v0/key/list") {
              return json({
                Keys: recoveredKeyExists ? [{ Name: "pirate-lost", Id: KEY_B.peerId }] : [],
              });
            }
            if (url.pathname === "/api/v0/key/gen") {
              recoveredKeyExists = true;
              recoveredEvents.push("key/gen");
              throw new Error("socket reset");
            }
            if (url.pathname === "/api/v0/pin/ls") {
              recoveredEvents.push("pin/ls");
              return json({ Keys: { [ROOT_CID]: { Type: "recursive" } } });
            }
            if (url.pathname === "/api/v0/name/publish") {
              return new Response("gateway timeout", { status: 504 });
            }
            if (url.pathname === "/api/v0/name/resolve") {
              return filebaseUnresolved();
            }
            throw new Error(`unexpected ${url.pathname}`);
          },
        }),
      ),
    /ens_filebase_unavailable|ens_ipns_publish_failed/,
  );
  assert.deepEqual(recoveredEvents.slice(0, 3), [
    "key/gen",
    `onKeyCreated:${KEY_B.ipns}`,
    "pin/ls",
  ]);

  // 3. Pre-existing key without expectedIpns refuses with ens_key_label_occupied and never calls onKeyCreated.
  let occupiedCallback = false;
  await assert.rejects(
    () =>
      publishEnsListener(
        baseInput({
          keyLabel: "pirate-ens",
          allowCreate: true,
          onKeyCreated: () => {
            occupiedCallback = true;
          },
          fetcher: async (input) => {
            const path = new URL(reqUrl(input)).pathname;
            if (path === "/api/v0/key/list") {
              return json({ Keys: [{ Name: "pirate-ens", Id: KEY_A.peerId }] });
            }
            throw new Error(`unexpected ${path}`);
          },
        }),
      ),
    /ens_key_label_occupied/,
  );
  assert.equal(occupiedCallback, false);

  // 4. Error thrown by onKeyCreated aborts before pin/ls, dag/import, or name/publish.
  let afterKeyCalls = 0;
  await assert.rejects(
    () =>
      publishEnsListener(
        baseInput({
          keyLabel: "pirate-abort",
          allowCreate: true,
          onKeyCreated: async () => {
            throw new Error("persist_failed");
          },
          fetcher: async (input) => {
            const path = new URL(reqUrl(input)).pathname;
            if (path === "/api/v0/key/list") return json({ Keys: [] });
            if (path === "/api/v0/key/gen") return json({ Name: "pirate-abort", Id: KEY_A.peerId });
            afterKeyCalls += 1;
            throw new Error(`unexpected ${path}`);
          },
        }),
      ),
    /persist_failed/,
  );
  assert.equal(afterKeyCalls, 0);
});

test("publishEnsListener accepts only the real answer for a missing file, rejects arbitrary 400 and 401/403, and fails fast on HTTP 400 IPNS quota", async () => {
  // 1. The real answer for a missing file proceeds to dag/import.
  {
    let pinned = false;
    let importCalls = 0;

    const result = await publishEnsListener(
      baseInput({
        expectedIpns: KEY_A.ipns,
        fetcher: async (input) => {
          const url = new URL(reqUrl(input));
          if (url.pathname === "/api/v0/key/list") {
            return json({ Keys: [{ Name: "pirate-ens", Id: KEY_A.ipns }] });
          }
          if (url.pathname === "/api/v0/pin/ls") {
            if (!pinned) {
              return filebaseMissing(ROOT_CID);
            }
            return json({ Keys: { [ROOT_CID]: { Type: "recursive" } } });
          }
          if (url.pathname === "/api/v0/dag/import") {
            importCalls += 1;
            pinned = true;
            return filebaseImportNdjson(ROOT_CID, CAR_BYTES.byteLength);
          }
          if (url.pathname === "/api/v0/name/publish") {
            return json({ Name: KEY_A.ipns, Value: `/ipfs/${ROOT_CID}` });
          }
          if (url.pathname === "/api/v0/name/resolve") {
            return json({ Path: `/ipfs/${ROOT_CID}` });
          }
          throw new Error(`unexpected ${url.pathname}`);
        },
      }),
    );

    assert.deepEqual(result, { ipns: KEY_A.ipns, rootCid: ROOT_CID });
    assert.equal(importCalls, 1);
  }

  // 2. Arbitrary HTTP 400 responses on pin/ls fail closed as ens_filebase_unavailable without uploading.
  let badImportCalls = 0;
  const bad400Responses: Array<() => Response> = [
    () => filebaseMissing(OTHER_CID),
    () => json({ Message: "not pinned", Code: 1, Type: "error" }, 400),
    () => json({ Message: `invalid path "${ROOT_CID}"`, Code: 1, Type: "error" }, 400),
    () => json({ Message: `path '${ROOT_CID}' is not pinned`, Code: 0, Type: "error" }, 400),
    () => json({ Message: `path '${ROOT_CID}' is not pinned`, Code: 1, Type: "error" }, 500),
    () => json({ Message: `path '${ROOT_CID}' is not pinned`, Code: 1, Type: "warning" }, 400),
    () =>
      json(
        { Message: `path '${ROOT_CID}' is not pinned`, Code: 1, Type: "error", Extra: true },
        400,
      ),
    () => new Response("bad request", { status: 400 }),
  ];

  for (const makeRes of bad400Responses) {
    await assert.rejects(
      () =>
        publishEnsListener(
          baseInput({
            expectedIpns: KEY_A.ipns,
            fetcher: async (input) => {
              const path = new URL(reqUrl(input)).pathname;
              if (path === "/api/v0/key/list") {
                return json({ Keys: [{ Name: "pirate-ens", Id: KEY_A.ipns }] });
              }
              if (path === "/api/v0/pin/ls") {
                return makeRes();
              }
              if (path === "/api/v0/dag/import") {
                badImportCalls += 1;
                throw new Error("must not upload after invalid HTTP 400 pin/ls");
              }
              throw new Error(`unexpected ${path}`);
            },
          }),
        ),
      /ens_filebase_unavailable/,
    );
  }
  assert.equal(badImportCalls, 0);

  // 3. HTTP 401 and 403 stay ens_filebase_auth_failed.
  for (const status of [401, 403]) {
    await assert.rejects(
      () =>
        publishEnsListener(
          baseInput({
            expectedIpns: KEY_A.ipns,
            fetcher: async (input) => {
              const path = new URL(reqUrl(input)).pathname;
              if (path === "/api/v0/key/list") {
                return json({ Keys: [{ Name: "pirate-ens", Id: KEY_A.ipns }] });
              }
              if (path === "/api/v0/pin/ls") {
                return json({ Message: `path '${ROOT_CID}' is not pinned`, Code: 1, Type: "error" }, status);
              }
              throw new Error(`unexpected ${path}`);
            },
          }),
        ),
      /ens_filebase_auth_failed/,
    );
  }

  // 4. Exact HTTP 400 IPNS quota response on key/gen throws ens_ipns_quota_exceeded with zero extra key/list call.
  let listCalls = 0;
  let genCalls = 0;
  await assert.rejects(
    () =>
      publishEnsListener(
        baseInput({
          keyLabel: "pirate-quota",
          allowCreate: true,
          fetcher: async (input) => {
            const path = new URL(reqUrl(input)).pathname;
            if (path === "/api/v0/key/list") {
              listCalls += 1;
              return json({ Keys: [] });
            }
            if (path === "/api/v0/key/gen") {
              genCalls += 1;
              return json(
                {
                  Message: "You've reached the maximum number of names for your plan.",
                  Code: 1,
                  Type: "error",
                },
                400,
              );
            }
            throw new Error(`unexpected ${path}`);
          },
        }),
      ),
    /ens_ipns_quota_exceeded/,
  );
  assert.equal(listCalls, 1);
  assert.equal(genCalls, 1);
});
