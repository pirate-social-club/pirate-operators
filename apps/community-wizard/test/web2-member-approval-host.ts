// Separate process for the fixture registrar pin, just as in primary-admission.
// The installed page reader and closed ingress are the fixture inputs here.
// The Wizard prepares, pins, submits and reopens its actual registration.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Web2SetupInputs } from "../server/web2-setup.ts";

const spki = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
registerHooks({ resolve(name, context, resolve) {
  if (name.endsWith("/primary-registrar.ts")) return { shortCircuit: true,
    url: "data:text/javascript," + encodeURIComponent("export const primaryRegistrarKeys = " + JSON.stringify([{ keyId: "fixture", spki }])) };
  return resolve(name, context);
} });
const { createWizardServer } = await import("../server/http.ts");
const { hostedOriginFixture, roles } = await import("../../../test/fixtures/web2-hosted-origin.ts");
const { directoryInstanceId } = await import("../../../packages/community/shared-identity.ts");
const cleanups: (() => Promise<void>)[] = [];
const f = await hostedOriginFixture({ after(fn) { cleanups.unshift(fn); } });
f.inputs.hostedOrigin = undefined;
f.inputs.signingOrigin = "https://signing.fixture.example";
f.inputs.checkSigningOrigin = async () => {};
f.inputs.mediaStorage = {
  status: async () => ({ generation: 1, savedAt: 1,
    check: { pinCount: 0, responseSha256: "a".repeat(64), checkedAt: 1 },
    observation: { outcome: "ok", checkedAt: 1 } }),
} as unknown as Web2SetupInputs["mediaStorage"];
const primaryChoice = { hostnameMode: "hns-primary", hostname: "upstream.test" } as const;
const origin = "https://" + primaryChoice.hostname;
const key = ("0x" + "d".repeat(64)) as `0x${string}`;
const communityId = directoryInstanceId(6343, key);
function inputs(origins: string[]): Partial<Web2SetupInputs> {
  const phone = { origins, ipv4: "192.0.2.1", revision: 2, publicKey: Buffer.alloc(32, 248).toString("base64url") };
  return {
    dns: undefined, primaryChoice, preassignedCommunityKey: key,
    checkCommunityUnregistered: async id => assert.equal(id, communityId),
    primaryIngress: { origin, phone, configurationFile: join(f.directory, "config"),
      tls: { kind: "hns-primary", placement: { ipv4: phone.ipv4, ipv6: null, hostFingerprint: "1".repeat(64) } },
    } as Web2SetupInputs["primaryIngress"],
    ensMirror: { read: async () => null, readMemberPage: async () => ({
      installationId: "test-host", canonicalOrigin: origin, expectedCommunityId: communityId, generation: 2, phone,
    }) } as unknown as Web2SetupInputs["ensMirror"],
  };
}
process.on("disconnect", async () => { for (const close of cleanups) await close(); });
async function prepare(origins: string[]) {
  const selected = inputs(origins);
  const setup = await f.open(selected);
  const saved = await setup.send("identity-save", { revision: setup.snapshot().revision, name: "Studio" });
  await setup.send("prepare", { revision: saved.revision, ...roles, ...primaryChoice });
  if (origins.length === 1)
    await assert.rejects(f.open(inputs([...origins, origins[0] + ".limo"])), /named_member_revision_unsupported/);
  const reopened = await f.open(selected);
  const view = reopened.snapshot();
  assert(!view.communityAddress && !view.controllerAuthorized && view.challenge && !f.attempts.length);
  const submitted = JSON.parse(f.preparations.at(-1)!);
  assert.equal(submitted.uri, view.selection?.configurationUri);
  const server = createWizardServer(undefined, fileURLToPath(new URL("../dist/", import.meta.url)),
    { infisical: false, cloudflare: false }, { web2: reopened, authorizeWeb2: async () => {} });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.unshift(async () => server[Symbol.asyncDispose]());
  const address = server.address();
  assert(address && typeof address !== "string");
  process.send!({ url: "http://127.0.0.1:" + address.port, app: submitted.config.app, uri: submitted.uri, challenge: view.challenge });
}
const native = "https://site.eth";
process.once("message", () => prepare([native, native + ".limo"]));
await prepare([native]);
