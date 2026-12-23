import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { inflateSync } from "node:zlib";
import { createWeb2Setup, type Web2SetupInputs } from "../apps/community-wizard/server/web2-setup.ts";
import { createWeb2DnsSetup } from "../apps/community-wizard/server/web2-dns-setup.ts";
import { createWeb2Journal, web2Wire } from "../apps/community-wizard/server/web2-journal.ts";
import { hashText } from "../packages/community/common.ts";
import { enrollmentTypedData, parsePlan, policyHash } from "../packages/community/hosted-enrollment.ts";
import { parseWeb2ProfileDocument } from "../packages/community/web2-directory.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import { linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import { generateKeyPairSync } from "node:crypto";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { nativeCanonical, nativeDigest } from "../packages/community/native-business-binding.ts";
import { communityFetch, type CommunityEnv } from "../services/community-application.ts";
import { communityRuntime } from "./community-runtime.ts";
import { releasePostsFixture } from "./fixtures/release-posts.ts";
import { wizardInputs } from "./fixtures/web2-wizard-inputs.ts";
import { a, h } from "./fixtures/web2-directory.ts";

import { jpeg, quarters } from "./fixtures/community-image.ts";

test("installed Web2 community exposes only the images approved for this draft", async (t) => {
  const inputs = await wizardInputs();
  const selected = {
    name: "Harbor lights",
    origin: "https://community.example",
    controller: a("4"),
    publisher: a("5"),
  };
  const directory = await mkdtemp(join(tmpdir(), "community-images-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const clock = () => Math.floor(Date.now() / 1000);
  const { policy } = inputs;
  // Simulated DNS, speech status, publisher selection and enrollment service.
  let txt = "";
  const dns = await createWeb2DnsSetup({
    directory,
    resolver: {
      resolveTxt: async () => [[txt]],
      resolve4: async () => [],
      resolve6: async () => [],
    },
  });
  const setup = await createWeb2Setup(directory, {
    ...inputs,
    dns,
    clock,
    publisherProof: {
      selected: async () => ({ address: selected.publisher, custodyBindingDigest: h("1") }),
      signEnrollment: async () => assert.fail("unexpected signing"),
    },
    speechCredential: {
      status: async () => ({ check: { checkedAt: clock() }, observation: { outcome: "ok" } }),
    } as Web2SetupInputs["speechCredential"],
    pinConfiguration: async ({ bytes }) => assert(!new TextDecoder().decode(bytes).includes(jpeg)),
    transport: async (_, init) => {
      const request = JSON.parse(String(init?.body));
      assert(!JSON.stringify(request).includes(jpeg));
      const plan = prepareWeb2Registration(
        parseWeb2ProfileDocument(request.profile),
        request.config,
        request.uri,
        policy.registrar,
        BigInt(policy.registrarRevision),
      );
      const enrollment = {
        schema: "pirate.hosted-enrollment/1" as const,
        id: hashText("hosted-enrollment:" + plan.commitment),
        inviteId: null,
        allowanceId: null,
        expiresAt: clock() + 300,
        policyHash: policyHash(policy),
        noticeSha256: policy.noticeSha256,
        plan,
      };
      return Response.json(
        web2Wire({
          schema: enrollment.schema,
          enrollmentId: enrollment.id,
          expiresAt: enrollment.expiresAt,
          typedData: enrollmentTypedData(enrollment),
        }),
      );
    },
  });
  const send = (action: string, body: object) => setup.send(action, { revision: setup.snapshot().revision, ...body });
  await send("identity-save", { name: selected.name, images: { avatar: jpeg, cover: jpeg } });
  await send("dns-select", { name: "Earlier name", hostname: new URL(selected.origin).hostname });
  txt = dns.snapshot().challenge!.value;
  await send("dns-check", {});
  const prepared = await send("prepare", {
    controller: selected.controller,
    publisher: selected.publisher,
    noticeAccepted: true,
  });
  assert.equal(prepared.selection?.name, selected.name);
  assert(!JSON.stringify(prepared).includes(jpeg));
  await assert.rejects(send("identity-save", { name: selected.name }), /web2_original_selection_changed/);
  // Fixture proof bytes only. Stop before any installation or transaction.
  await send("authorize", { signature: "0x01" });
  const reopened = await createWeb2Journal(directory, policy, inputs.hostInstallationId, clock);
  const draft = reopened.enrollmentDraft();
  assert.deepEqual(draft.images, { avatar: jpeg, cover: jpeg });
  const deployment = draft.deployment;
  const plan = parsePlan(reopened.journal.plan);
  assert.throws(() => linuxWeb2DraftFrom({ ...draft, images: { publish: false, avatar: jpeg } }));
  assert.throws(() => linuxWeb2DraftFrom({ ...draft, images: { avatar: "https://other.example" } }));
  const runtime = await communityRuntime();
  t.after(() => runtime.dispose());
  await runtime.db
    .prepare(
      "CREATE TABLE native_application_original(singleton INTEGER PRIMARY KEY, original_digest TEXT, original_json TEXT)",
    )
    .run();
  // Ephemeral fixture signatures for the real verification path, never written to disk.
  const pair = generateKeyPairSync("ed25519");
  const trust = { keyId: "fixture", spki: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64") };
  const sign = (value: unknown) => signRecord(value, trust, pair.privateKey.export({ type: "pkcs8", format: "der" }));
  const durableScope = "a".repeat(64);
  const release = sign({
    schema: "pirate.complete-linux-web2-release/1",
    artifactDigest: h("1"),
    sourceDigest: h("2"),
    graph: { installationId: "fixture", durableScope, directoryRuntimeBinding: JSON.stringify(deployment) },
  });
  // The public reads below have an empty local post index and cannot sign or publish.
  const posts = releasePostsFixture(
    { address: plan.config.publisher } as Parameters<typeof releasePostsFixture>[0],
    plan.config,
  );
  const { images: approved, ...withoutImages } = draft;
  for (const images of [undefined, { publish: true, avatar: jpeg }, { cover: jpeg }, { avatar: quarters }, approved]) {
    const owned = linuxWeb2DraftFrom({ ...withoutImages, ...(images && { images }) });
    const record = sign({
      schema: "pirate.linux-web2-install-plan/1",
      planId: "web2-" + draft.enrollment.enrollmentId.slice(2),
      installationId: "fixture",
      durableScope,
      generation: 1,
      draft: owned,
      releaseArtifactDigest: h("1"),
      releaseSourceDigest: h("2"),
      targetDigest: h("3"),
      hostFingerprint: "fixture",
      enrollment: {
        schema: "pirate.linux-web2-installation-authorization/1",
        enrollmentId: draft.enrollment.enrollmentId,
        controller: selected.controller,
      },
      registrationAuthority: { registrar: plan.registrar, registrarRevision: "3", maxSafeBlockAgeSeconds: "600" },
    });
    const original = { schema: "pirate.web2-native-application-original/1", record, release, trust, durableScope };
    const raw = nativeCanonical(original);
    await runtime.db
      .prepare("INSERT OR REPLACE INTO native_application_original VALUES(1,?,?)")
      .bind(nativeDigest(original), raw)
      .run();
    const env = { DB: runtime.db, COMMUNITY_NAME: owned.name, NATIVE_APPLICATION_ORIGINAL_JSON: raw } as CommunityEnv;
    const call = (path: string) =>
      communityFetch(new Request(selected.origin + path), env, {
        deployment,
        configuration: async () => plan.config,
        freshConfiguration: async () => plan.config,
        publicReads: { client: posts.client, profile: posts.profile },
        verifyLogin: async () => assert.fail("unexpected login"),
        creatorHealth: async () => assert.fail("unexpected creator check"),
      });
    const response = await call("/api/public/community");
    const community = (await response.json()) as Record<string, unknown>;
    assert.equal(response.status, 200, JSON.stringify(community));
    assert.equal(community.name, selected.name);
    assert(!JSON.stringify(community).includes(jpeg));
    const manifest = (await (await call("/api/public/community/app.webmanifest")).json()) as { name: string };
    assert.equal(manifest.name, selected.name);
    const icon = Buffer.from(await (await call("/api/public/community/icon-192.png")).arrayBuffer());
    // Our encoder writes one IDAT chunk after the header, each row behind a zero filter byte.
    const rows = inflateSync(icon.subarray(41, 41 + icon.readUInt32BE(33)));
    const color = (x: number, y: number) => [...rows.subarray(y * 769 + 1 + x * 4, y * 769 + 4 + x * 4)];
    // Without a picture the icon is a light ring and dot on the page's dark colour.
    if (!images?.avatar) assert.deepEqual([color(4, 4), color(96, 96)], [[10, 10, 10], [245, 245, 245]]);
    if (images?.avatar === quarters)
      for (const [x, y, expected] of [
        [48, 48, [224, 0, 0]], [144, 48, [0, 176, 0]], [48, 144, [0, 0, 224]], [144, 144, [240, 240, 240]],
      ] as const)
        color(x, y).forEach((value, i) => assert(Math.abs(value - expected[i]!) < 12, `${x},${y}: ${color(x, y)}`));
    for (const kind of ["avatar", "cover"] as const) {
      const path = "/api/public/community/" + kind + ".jpg";
      const photo = await call(path);
      if (!images?.[kind]) {
        assert(!Object.hasOwn(community, kind + "Url"));
        assert.equal(photo.status, 404);
      } else {
        assert.equal(community[kind + "Url"], path);
        assert.equal(photo.status, 200);
        assert.equal(photo.headers.get("x-content-type-options"), "nosniff");
        assert.equal(photo.headers.get("cache-control"), "no-store");
        assert.equal(photo.headers.get("content-type"), "image/jpeg");
        assert.equal(Buffer.from(await photo.arrayBuffer()).toString("base64"), images[kind]);
      }
    }
  }
});
