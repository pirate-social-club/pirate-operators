// Populated renewal repro. Simulate RPC/IPFS, enrollment, host readback and custody.
// Both installed records and service registrations carry real fixture signatures.
import type { Hex } from "viem";
import type {
  ManagedPublishingConfiguration,
  ManagedPublishingRegistration,
} from "../../packages/release/managed-publishing-admission.ts";
import type { InstalledWeb2ManagedServiceInputs } from "../../deploy/linux/web2-managed-service-inputs.ts";
import { planDocument } from "../../packages/community/hosted-enrollment.ts";
import { prepareWeb2Registration } from "../../packages/community/web2-registration-chain.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { generateKeyPairSync } from "node:crypto";
import {
  decodeAbiParameters,
  erc6492SignatureValidatorByteCode,
  keccak256,
  recoverAddress,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { a, h, web2DirectoryFixture } from "./web2-directory.ts";

import { signRecord } from "../../deploy/linux/installed-records.ts";
import { linuxWeb2DraftFrom } from "../../packages/community-setup/linux-web2-profile.ts";
import { hashJson, hashText } from "../../packages/community/common.ts";
import { web2ProfileDocument } from "../../packages/community/web2-directory.ts";
import {
  CATALOG_OWNER_POLICY_VERSION as version,
  CATALOG_OWNER_POLICY_HASH as sha256,
} from "../../packages/community/owner-policy.ts";
import { ownerGrantDigest } from "../../packages/release/owner-grant.ts";

function issuer(keyId: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const trust = {
    keyId,
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
  return {
    trust,
    async provisionFixtureSigner(file: string) {
      assert.equal(keyId, "host");
      const bytes = privateKey.export({ type: "pkcs8", format: "der" });
      try {
        await writeFile(file, bytes, { mode: 0o600, flag: "wx" });
      } finally {
        bytes.fill(0);
      }
    },
    sign: <T>(body: T) =>
      signRecord(
        body,
        trust,
        privateKey.export({ type: "pkcs8", format: "der" }),
      ),
  };
}
export async function renewalFixture(
  credential = "unused",
  actors?: {
    publisher: Hex;
    attendedInstallationId?: string;
    moderationSigner?: Hex;
    postsHash?: Hex;
    recognition?: { signer: string; providerBindingSha256: string };
  },
) {
  const controller = privateKeyToAccount(generatePrivateKey());
  const recognition = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: h("2"),
    origin: "https://managed.example",
    signer: actors?.recognition?.signer ?? a("7"),
    providerBindingSha256: actors?.recognition?.providerBindingSha256 ?? h("3"),
  };
  const policy = { version, sha256 };
  const f = await web2DirectoryFixture(
    1,
    "",
    {
      admission: policy,
      moderationSigner: actors?.moderationSigner ?? a("6"),
      recognition: { ...recognition, sha256: hashJson(recognition) },
    },
    { chainId: 6343, controller: controller.address.toLowerCase() as Hex, publisher: actors?.publisher },
  );
  const {
    communityId,
    installationId,
    publisher,
    chainId,
    postsContract,
    app,
  } = f.config;
  const origin = app.origin,
    serviceOrigin = recognition.origin,
    hostInstallationId = actors?.attendedInstallationId ?? "offline-host",
    ownerWallet = a("8");
  const plan = prepareWeb2Registration(
    f.profile,
    f.config,
    f.records[0].pin.uri,
    a("9"),
    1n,
  );
  const enrollmentId = hashText(`hosted-enrollment:${plan.commitment}`),
    transactionHash = keccak256("0x00");
  f.state.originalHash = transactionHash;
  const clock = { now: Math.floor(Date.now() / 1000) };
  f.state.safeTimestamp = f.state.web2ObservedAt = BigInt(clock.now);
  f.state.web2ValidUntil = f.state.safeTimestamp + 3600n;
  const profile = web2ProfileDocument(f.profile);
  const draft = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1",
    name: app.label,
    origin,
    configuration: f.config,
    enrollment: {
      schema: "pirate.hosted-enrollment-status/1",
      enrollmentId,
      communityId,
      installationId,
      profile,
      configurationUri: f.records[0].pin.uri,
      operations: [
        {
          kind: "registration",
          state: "consumed",
          transactionHash,
          receipt: { transactionHash, blockNumber: String(f.records[0].block), blockHash: f.state.hash },
        },
      ],
    },
    deployment: {
      schema: "pirate.community-deployment/2",
      name: app.label,
      origin,
      planId: "2".repeat(64),
      postingPeriod: "offline",
      rpcUrl: "http://127.0.0.1",
      ipfsGateways: ["http://127.0.0.1"],
      managedOrigin: serviceOrigin,
      directoryProfile: profile,
      posts: {
        address: postsContract,
        runtimeCodeHash: actors?.postsHash ?? hashText("posts"),
        deploymentBlock: "1",
      },
      freshness: { maxSafeBlockAgeSeconds: "120" },
    },
  });
  // Only emulate the ephemeral EOA for this in-process RPC. No actual EVM.
  const client = {
    ...f.client,
    async call({ data, blockNumber }: { data?: Hex; blockNumber?: bigint }) {
      assert.equal(blockNumber, f.state.safe);
      assert(data && data.startsWith(erc6492SignatureValidatorByteCode));
      const [address, hash, signature] = decodeAbiParameters(
        [{ type: "address" }, { type: "bytes32" }, { type: "bytes" }],
        `0x${data.slice(erc6492SignatureValidatorByteCode.length)}`,
      );
      assert.equal(address.toLowerCase(), draft.configuration.controller);
      return {
        data:
          (await recoverAddress({ hash, signature })) === controller.address
            ? ("0x01" as const)
            : ("0x00" as const),
      };
    },
  };
  const chain = {
    client,
    send: f.transport,
    deployment: profile,
    registrar: a("9"),
    registrarRevision: 1n,
    now: () => BigInt(clock.now),
    maxSafeBlockAgeSeconds: 120n,
  };
  const service = issuer("service"),
    destination = { chainId, publisher, postsContract };
  const binding = {
    keyReference: actors?.attendedInstallationId ? "publisher" : "fixture",
    generation: 1,
    installationId: hostInstallationId,
    publisher,
  };
  const custodyBindingDigest = hashJson(binding);
  const scope: ManagedPublishingRegistration["scope"] = {
    schema: "pirate.web2-owner-grant-scope/1",
    enrollmentId,
    installationId,
    hostInstallationId,
    deploymentDigest: hashJson(draft.deployment),
    communityId,
    origin,
    controller: draft.configuration.controller,
    ownerWallet,
    policy,
    ...destination,
    chainId: 6343,
  };
  function config(
    admissionReference: string,
    validFrom: number,
    expiresAt: number,
  ): ManagedPublishingConfiguration {
    const g: ManagedPublishingRegistration["grant"] = {
      sha256: "",
      schema: "pirate.owner-publishing-grant/1",
      communityId,
      communityOrigin: origin,
      ownerWallet,
      policy,
      destination,
      validFrom,
      expiresAt,
      limits: {
        songs: 2,
        pinAdds: 10,
        pinBytes: "16777216",
        recognitionRequests: 8,
        postFeeWei: "90000000000000",
      },
    };
    const r: ManagedPublishingRegistration = {
      schema: "pirate.managed-publishing-registration/1",
      issuerKeyId: service.trust.keyId,
      admissionReference,
      serviceOrigin,
      scope,
      grant: { ...g, sha256: ownerGrantDigest(g) },
      deployment: draft.deployment,
      configurationSha256: f.records[0].pin.sha256,
      registrationOriginal: {
        plan: planDocument(plan),
        rawTransaction: "0x00",
        transactionHash,
      },
      custody: { ...binding, custodyBindingDigest },
      credential: {
        keyReference: actors?.attendedInstallationId ? "service-auth" : "unused",
        generation: 1,
        sha256: hashText(credential),
      },
      moderation: { budgetPeriod: "offline", requestCap: 1 },
    };
    return {
      schema: "pirate.managed-publishing-service/1",
      origin: serviceOrigin,
      journal: { epoch: h("1"), restoreAnchorSha256: h("2") },
      registrations: [service.sign(r)],
      disabledAdmissionReferences: [],
    };
  }

  const host = issuer("host");
  function installed(config: ManagedPublishingConfiguration) {
    return host.sign<InstalledWeb2ManagedServiceInputs>({
      schema: "pirate.linux-web2-managed-service-inputs/1",
      installationId: hostInstallationId,
      serviceTrust: service.trust,
      ...(actors?.attendedInstallationId ? { managedProfileGeneration: 1, managedProfileHash: hashText("offline profile") } : {}),
      registration: structuredClone(config.registrations[0]),
      publisherPolicy: {
        schema: "pirate.hosted-enrollment-policy/1",
        pilotId: "offline",
        deployment: profile,
        serviceOrigin,
        registrar: chain.registrar,
        registrarRevision: "1",
        funder: a("7"),
        noticeSha256: hashText("offline"),
        inviteMaxSeconds: 30,
        challengeSeconds: 10,
        maxSafeBlockAgeSeconds: 120,
        broadcastRetrySeconds: 1,
        maxBroadcastAttempts: 1,
        registrationGas: "1",
        topupGas: "1",
        maxFeePerGas: "1",
        maxPriorityFeePerGas: "1",
        extraFeeCeiling: "0",
        extraFeeField: "none",
        globalCeiling: "1",
        communityCeiling: "1",
        recipientCeiling: "1",
        controllerInitialWei: "0",
        publisherInitialWei: "0",
      },
    });
  }
  return {
    clock,
    directoryState: f.state,
    directoryRecords: f.records,
    chain,
    draft,
    controller,
    config,
    installed,
    host,
    service,
    scope,
    custodyBindingDigest,
    transactionHash,
  };
}
