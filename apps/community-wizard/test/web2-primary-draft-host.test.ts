import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";

// Reuse the isolated installation fixture before loading the Wizard in this test process.
await import("../../../test/fixtures/primary-service-key.ts");
const { requestLocalPrimaryDraft } = await import("../server/web2-primary-draft-host.ts");
const { hostedOriginFixture, roles } = await import("../../../test/fixtures/web2-hosted-origin.ts");
const { directoryInstanceId } = await import("../../../packages/community/shared-identity.ts");

const target = {
  installationId: "first-host",
  primaryChoice: { hostnameMode: "hns-primary", hostname: "audio.example" },
  revision: 1,
} as const;

// An empty directory would pass the saved-selection check without an ID.
// Neither the composed reference nor a matching hostname can fill that gap.
test("no paired inputs are opened without independent first-site identity", async () => {
  let opened = 0;
  const inputs = async () => { opened++; return undefined; };
  for (const id of [undefined, "", "other-host"]) {
    await assert.rejects(requestLocalPrimaryDraft(target, async () => id, inputs),
      { code: "web2_host_identity_required" });
  }
  await assert.rejects(requestLocalPrimaryDraft({ ...target, returning: true },
    async () => target.installationId, inputs), { code: "web2_primary_local_only" });
  await assert.rejects(requestLocalPrimaryDraft({ ...target, revision: 0 },
    async () => target.installationId, inputs), { code: "web2_revision_changed" });
  assert.equal(opened, 0);
});

test("a matching host reference alone cannot supply the private planning inputs", async () => {
  await assert.rejects(requestLocalPrimaryDraft(target, async () => target.installationId,
    async () => undefined), { code: "web2_primary_review_required" });
});

async function ports() {
  const servers = [createServer(), createServer()];
  try {
    return await Promise.all(servers.map(async server => {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert(address && typeof address !== "string");
      return address.port;
    }));
  } finally {
    await Promise.all(servers.map(server => server[Symbol.asyncDispose]()));
  }
}

// Send the closing brace only once the inner Wizard starts consuming the
// authenticated body. A refusal at the proxy would not exercise the race.
async function slowClear(origin: string, innerPort: number, headers: Record<string, string>, lose: () => void) {
  const started = channel("http.server.request.start");
  const post = request(origin + "/api/web2/selection-clear", {
    method: "POST", headers, signal: AbortSignal.timeout(5000),
  });
  let lost = false;
  function observe(message: unknown) {
    const { request: incoming } = message as { request: IncomingMessage };
    if (incoming.socket.localPort !== innerPort || incoming.url !== "/api/web2/selection-clear") return;
    incoming.on("newListener", event => {
      if (event !== "readable" || lost) return;
      lost = true;
      setImmediate(() => { lose(); post.end("}"); });
    });
  }
  started.subscribe(observe);
  try {
    const response = once(post, "response");
    post.write('{"revision":1');
    const [reply] = await response;
    let text = "";
    for await (const chunk of reply) text += chunk;
    assert(lost);
    assert.equal(reply.statusCode, 503);
    assert.equal(JSON.parse(text).code, "web2_host_identity_required");
  } finally {
    started.unsubscribe(observe);
    post.destroy();
  }
}

test("paired Save and Clear retain the same host through durable replacement", async t => {
  const f = await hostedOriginFixture(t);
  const { directory, journal } = f;
  const marker = join(directory, "web2-wizard-initialized.json");
  const pairingNonceDirectory = join(directory, "nonces"), dist = join(directory, "dist");
  await mkdir(pairingNonceDirectory, { mode: 0o700 });
  await mkdir(dist, { mode: 0o700 });
  await writeFile(join(dist, "index.html"), "");
  const { installationId, primaryChoice } = target;
  const hostname = primaryChoice.hostname;
  const canonicalOrigin = "https://" + hostname;
  const digest = "1".repeat(64);
  const preassignedCommunityKey = ("0x" + "d".repeat(64)) as `0x${string}`;
  const phone = { ipv4: "192.0.2.1", revision: 2, origins: ["https://site.eth"],
    publicKey: Buffer.alloc(32, 248).toString("base64url") };
  const primaryIngress = {
    schema: "pirate.linux-public-ingress/1" as const, origin: canonicalOrigin, phone,
    upstream: canonicalOrigin, upstreamServerName: hostname, upstreamCaSha256: digest, upstreamCaFile: "/fixture/ca",
    executable: "/fixture/ingress", executableSha256: digest, configurationFile: "/fixture/config",
    dataDirectory: "/fixture/data", httpPort: 80, httpsPort: 443,
    tls: { kind: "hns-primary" as const, placement: { ipv4: phone.ipv4, ipv6: null, hostFingerprint: digest },
      entrance: { hnsHostname: hostname, tlsCertFile: "/fixture/tls/cert", tlsKeyFile: "/fixture/tls/key",
        tlsCertSha256: digest, allowedSpkiSha256: [digest] } },
  };
  const member = {
    schema: "pirate.member-install/1" as const, installationId, canonicalOrigin, phone, generation: 2 as const,
    expectedCommunityId: directoryInstanceId(6343, preassignedCommunityKey), ens: "site.eth",
    sourceCommit: "1".repeat(40), version: "1+11111111", inventorySha256: digest, packerSha256: digest,
  };
  const { notice, policy, configuration, deployment } = f.inputs;
  let current: string | undefined = installationId;
  let held = false;
  const released: (number | undefined)[] = [];
  const read = Object.assign(async () => current, {
    async retain() {
      assert(!held);
      held = true;
      return () => {
        assert(held);
        held = false;
        released.push(existsSync(marker) ? JSON.parse(readFileSync(journal, "utf8")).revision : undefined);
      };
    },
  });
  const [frontPort, innerPort] = await ports();
  const origin = "http://127.0.0.1:" + frontPort;
  for (const step of ["publisher", "save", "slow-clear", "page", "clear"]) {
    current = installationId;
    let writing = false;
    const pairingSecret = randomBytes(32);
    const inputs = async () => ({
      directory, dist, pairingNonceDirectory, pairingSecret, frontPort, innerPort,
      policy, notice, configuration, deployment, primaryIngress, preassignedCommunityKey,
      hostInstallationId: installationId, controller: roles.controller,
      async assertHeld() {},
      async inspect() { assert.fail("private inspection was not requested"); },
      publisher: { async selected() {
        const publisher = await f.inputs.publisherProof!.selected();
        if (writing && step === "publisher") current = undefined;
        return publisher;
      } },
      planning: {
        kind: "local" as const,
        async authorizeReadback() { assert.fail("private review was not requested"); },
        async readMemberPage() {
          if (writing && step === "page") current = "other-host";
          return member;
        },
      },
    });
    if (step === "publisher")
      await assert.rejects(requestLocalPrimaryDraft(target, async () => current, inputs),
        { code: "web2_host_identity_required" });
    const host = await requestLocalPrimaryDraft(target, read, inputs);
    try {
      const paired = await fetch(origin + "/pair", { method: "POST", redirect: "manual", headers: { origin },
        body: new URLSearchParams({ code: pairingSecret.toString("base64url") }) });
      assert.equal(paired.status, 303);
      const cookie = paired.headers.get("set-cookie")!.split(";")[0];
      const state = await fetch(origin + "/api/web2/state", { headers: { cookie } });
      assert.equal(state.status, 200);
      const { csrf, view } = await state.json() as { csrf: string; view: { revision: number } };
      const headers = { origin, cookie, "x-wizard-token": csrf, "content-type": "application/json" };
      const revision = view.revision;
      if (step === "save") {
        const url = origin + "/api/web2/identity-save";
        const body = JSON.stringify({ revision, name: "Studio" });
        for (const change of [{ cookie: "" }, { "x-wizard-token": "" }, { origin: "https://other.example" }]) {
          const denied = await fetch(url, { method: "POST", headers: { ...headers, ...change }, body });
          assert.equal(denied.status, 403);
        }
        assert(!existsSync(journal) && !existsSync(marker));
      }
      const before = revision ? [await readFile(journal), await readFile(marker)] : undefined;
      writing = true;
      if (step === "slow-clear") {
        assert.equal(revision, 1);
        await slowClear(origin, innerPort, headers, () => { current = undefined; });
      } else {
        const clear = step === "clear";
        const body = JSON.stringify(clear ? { revision } : { revision, name: revision ? "Harbor" : "Studio" });
        const url = origin + "/api/web2/" + (clear ? "selection-clear" : "identity-save");
        const reply = await fetch(url, { method: "POST", headers, body });
        if (clear || step === "save") {
          assert.equal(reply.status, 200);
          const saved = await f.read();
          assert.equal(saved.revision, revision + 1);
          assert.equal(saved.primaryDraft.choice === null, clear);
          assert.equal(released.at(-1), saved.revision);
          continue;
        }
        assert.equal(reply.status, 503);
        assert.equal((await reply.json() as { code: string }).code, "web2_host_identity_required");
      }
      if (before) assert.deepEqual([await readFile(journal), await readFile(marker)], before);
      else assert(!existsSync(journal) && !existsSync(marker));
    } finally {
      await host.close();
      assert(!held);
    }
  }
  assert.deepEqual([f.pins, f.preparations, f.attempts], [[], [], []]);
});
