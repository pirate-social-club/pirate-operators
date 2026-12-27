import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { tmpdir } from "node:os";
import {
  createWeb2Setup,
  type Web2SetupInputs,
} from "../../apps/community-wizard/server/web2-setup.ts";
import type {
  HostedOriginPorts,
  OriginBinding,
} from "../../apps/community-wizard/server/web2-hosted-origin.ts";
import { signRecord } from "../../deploy/linux/installed-records.ts";
import { CommunityError, hashJson, hashText } from "../../packages/community/common.ts";
import {
  enrollmentTypedData,
  policyHash,
} from "../../packages/community/hosted-enrollment.ts";
import { parseWeb2ProfileDocument } from "../../packages/community/web2-directory.ts";
import { prepareWeb2Registration } from "../../packages/community/web2-registration-chain.ts";
import { linuxWeb2DraftFrom } from "../../packages/community-setup/linux-web2-profile.ts";
import { a, h, web2DirectoryFixture } from "./web2-directory.ts";

export const roles = {
  controller: a("4"),
  publisher: a("5"),
  noticeAccepted: true,
};
export const origin = "https://site-17.hosted.example";
const unused = async (): Promise<never> => assert.fail("unexpected effect");

// Ephemeral, in-memory test signers. No provider, DNS, chain or HTTP traffic.
function signer(keyId: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust = {
    keyId,
    spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  return {
    trust,
    sign: <T>(body: T) =>
      signRecord(
        body,
        trust,
        privateKey.export({ format: "der", type: "pkcs8" }),
      ),
  };
}

export async function hostedOriginFixture(t: {
  after(cleanup: () => Promise<void>): void;
}) {
  const directory = await mkdtemp(join(tmpdir(), "wizard-origin-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const journal = join(directory, "web2-wizard-original.json");
  const read = async () => JSON.parse(await readFile(journal, "utf8"));
  const { config, profile } = await web2DirectoryFixture();
  const { communityKey, communityId, installationId, ...deployment } = profile;
  const notice = "Offline setup";
  const names = signer("verifier"),
    zone = signer("issuer");
  const state = {
    now: 1800000000,
    dropAllocation: false,
    reserved: false,
    dropPrepare: false,
    funded: false,
    origin,
    invalidName: false,
    expired: false,
    wrongAllocation: false,
    forged: false,
  };
  const attempts: OriginBinding[] = [],
    pins: string[] = [],
    preparations: string[] = [];
  const drafts: ReturnType<typeof linuxWeb2DraftFrom>[] = [];
  const hostedOrigin: HostedOriginPorts = {
    verifier: {
      trust: names.trust,
      kinds: ["ens", "hns"],
      async verify(binding) {
        const record = names.sign({
          schema: "pirate.verified-community-name/1" as const,
          operationId: hashJson(
            state.invalidName ? { ...binding, controller: a("7") } : binding,
          ),
          evidenceDigest: h("b"),
          verifiedAt: state.now - 1,
          expiresAt: state.expired ? state.now : state.now + 60,
        });
        if (state.forged) record.body.evidenceDigest = h("c");
        return record;
      },
    },
    issuer: {
      trust: zone.trust,
      zone: "hosted.example",
      async allocate(binding, proof) {
        attempts.push(binding);
        const saved = await read();
        assert.deepEqual(saved.hostedOrigin.binding, binding);
        assert.deepEqual(saved.hostedOrigin.verification, proof);
        if (state.reserved) throw new CommunityError("origin_already_reserved", 409);
        if (state.dropAllocation) throw Error("lost allocation reply");
        return zone.sign({
          schema: "pirate.allocated-community-origin/1" as const,
          operationId: hashJson(
            state.wrongAllocation
              ? { ...binding, installationId: h("a") }
              : binding,
          ),
          origin: state.origin,
        });
      },
    },
  };
  const inputs: Web2SetupInputs = {
    hostedOrigin,
    hostInstallationId: "test-host",
    notice,
    clock: () => state.now,
    policy: {
      schema: "pirate.hosted-enrollment-policy/1",
      pilotId: "offline",
      serviceOrigin: "https://registrar.example",
      deployment: { ...deployment, chainId: 6343 },
      registrar: a("8"),
      funder: a("2"),
      registrarRevision: "3",
      noticeSha256: hashText(notice),
      inviteMaxSeconds: 900,
      challengeSeconds: 900,
      maxSafeBlockAgeSeconds: 600,
      broadcastRetrySeconds: 10,
      maxBroadcastAttempts: 3,
      registrationGas: "100000",
      topupGas: "21000",
      maxFeePerGas: "1",
      maxPriorityFeePerGas: "0",
      extraFeeCeiling: "0",
      extraFeeField: "none",
      globalCeiling: "0",
      communityCeiling: "0",
      recipientCeiling: "0",
      controllerInitialWei: "0",
      publisherInitialWei: "0",
    },
    deployment: {
      postingPeriod: "60",
      rpcUrl: "https://rpc.example",
      ipfsGateways: ["https://ipfs.example"],
      managedOrigin: "https://managed.example",
      posts: { address: a("3"), runtimeCodeHash: h("4"), deploymentBlock: "1" },
      freshness: { maxSafeBlockAgeSeconds: "600" },
    },
    configuration: {
      operatorPayments: config.operatorPayments,
      signingKeyId: config.feed.signingKeyId,
      policies: config.policies,
    },
    publisherProof: {
      selected: async () => ({
        address: roles.publisher,
        custodyBindingDigest: h("3"),
      }),
      signEnrollment: unused,
    },
    speechCredential: {
      status: async () => ({
        generation: 1,
        savedAt: state.now,
        check: { responseSha256: "a".repeat(64), checkedAt: state.now },
        observation: { outcome: "ok", checkedAt: state.now },
        definitiveObservation: { outcome: "ok", checkedAt: state.now },
      }),
      activeGeneration: unused,
      checkAndSave: unused,
      reconcile: unused,
      useApiKey: unused,
      recheckActive: unused,
      lastVerifiedAt: () => 0,
      dispose() {},
    },
    async pinConfiguration(pin) {
      pins.push(
        JSON.stringify([
          pin.operationId,
          pin.uri,
          new TextDecoder().decode(pin.bytes),
        ]),
      );
    },
    async transport(url, init) {
      assert.equal(url, "https://registrar.example/prepare");
      preparations.push(String(init?.body));
      const body = JSON.parse(String(init?.body));
      const plan = prepareWeb2Registration(
        parseWeb2ProfileDocument(body.profile),
        body.config,
        body.uri,
        inputs.policy.registrar,
        3n,
      );
      if (state.dropPrepare) throw Error("lost enrollment reply");
      const inviteId = state.funded ? h("6") : null;
      const enrollment = {
        schema: "pirate.hosted-enrollment/1" as const,
        id: hashText("hosted-enrollment:" + (inviteId ?? plan.commitment)),
        inviteId,
        allowanceId: state.funded ? h("7") : null,
        expiresAt: state.now + 600,
        policyHash: policyHash(inputs.policy),
        noticeSha256: inputs.policy.noticeSha256,
        plan,
      };
      return new Response(
        JSON.stringify(
          {
            schema: enrollment.schema,
            enrollmentId: enrollment.id,
            expiresAt: enrollment.expiresAt,
            typedData: enrollmentTypedData(enrollment),
          },
          (_, v) => (typeof v === "bigint" ? String(v) : v),
        ),
        { headers: { "content-type": "application/json" } },
      );
    },
    installation: {
      async prepare(value) {
        drafts.push(linuxWeb2DraftFrom(value));
        throw Error("stop before host effects");
      },
      apply: unused,
      status: unused,
      close: async () => {},
    },
  };
  const open = (extra: Partial<Web2SetupInputs> = {}) => createWeb2Setup(directory, { ...inputs, ...extra });
  let setup = await open();
  const send = (action: string, body: object = {}) =>
    setup.send(action, { revision: setup.snapshot().revision, ...body });
  const prepare = (communityAddress?: object, extra: object = {}) =>
    send("prepare", {
      ...roles,
      ...(communityAddress ? { communityAddress } : {}),
      ...extra,
    });
  return {
    open,
    send,
    prepare,
    inputs,
    attempts,
    state,
    pins,
    preparations,
    drafts,
    read,
    journal,
    directory,
    async restart() {
      setup = await open();
      return setup.snapshot();
    },
  };
}
