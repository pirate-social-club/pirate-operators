import assert from "node:assert/strict";
import test from "node:test";
import { CID } from "multiformats/cid";
import { base36 } from "multiformats/bases/base36";
import { base58btc } from "multiformats/bases/base58";
import { create as createDigest } from "multiformats/hashes/digest";
import { sha256 } from "viem";
import {
  publishEnsListener,
  type PublishEnsListenerInput,
} from "../apps/community-wizard/server/ens-listener.ts";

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

  const cases: Array<[Partial<PublishEnsListenerInput>, RegExp]> = [
    [{ token: "bad token" }, /ens_filebase_token_invalid/],
    [{ car: new Uint8Array(0) }, /ens_car_empty/],
    [{ carSha256: "00".repeat(32) }, /ens_car_sha256_mismatch/],
    [{ rootCid: `/ipfs/${ROOT_CID}` }, /ens_root_cid_invalid/],
    [{ keyLabel: "self" }, /ens_key_label_invalid/],
    [{ expectedIpns: `/ipns/${KEY_A.ipns}` }, /ens_ipns_invalid/],
    [{ expectedIpns: KEY_A.peerId }, /ens_ipns_invalid/],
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
      assert.equal(url.searchParams.get("arg"), ROOT_CID);
      if (!pinned) {
        return json({ Message: `path '${ROOT_CID}' is not pinned`, Code: 0, Type: "error" }, 500);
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
            : json({ Message: `path '${ROOT_CID}' is not pinned`, Code: 0, Type: "error" }, 500);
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
            if (path === "/api/v0/pin/ls") return json({ Message: "is not pinned" }, 500);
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
