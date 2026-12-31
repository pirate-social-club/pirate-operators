// In-process directory and IPFS plus a loopback publisher. The synthetic
// registration from installFirstRegistration is only decoded, never sent.
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { createWeb2SigningJournal } from "../../apps/community-wizard/server/web2-signing-journal.ts";
import { createWeb2BootstrapInstallation } from "../../deploy/linux/web2-service.ts";
import type { Web2InstallationHostInputs } from "../../deploy/linux/web2-local-installation.ts";
import type { SignedRecord } from "../../deploy/linux/installed-records.ts";
import type { Web2RuntimeBindingInputs } from "../../deploy/linux/web2-runtime-binding.ts";
import assert from "node:assert/strict";
import { keccak256, parseTransaction, type Hex, type PublicClient } from "viem";
import type { Web2ChainAuthority } from "../../deploy/linux/web2-profile-authority.ts";
import { preparePin } from "../../packages/community/ipfs.ts";
import {
  canonical,
  hashJson,
  hashText,
} from "../../packages/community/common.ts";
import {
  enrollmentDocument,
  enrollmentTypedData,
  parseEnrollment,
  parsePolicyDocument,
  policyHash,
} from "../../packages/community/hosted-enrollment.ts";
import { ownerAuthorizationTypedData } from "../../packages/community/owner-authorization-typed-data.ts";
import {
  installationReadbackMessage,
  installationReadbackTypedData,
  type Web2InstallationReadbackBinding,
} from "../../packages/community/web2-installation-readback.ts";
import { selectionFor } from "../../packages/release/managed-publishing-admission.ts";
import { web2Publisher } from "./web2-first-song-chain.ts";
import { renewalFixture } from "./web2-publishing-renewal.ts";
import { installFirstRegistration } from "./web2-renewal-installed.ts";

export async function renewalInstallation(joined = false, firstGrantSeconds = 30) {
  const postsCode = "0x6000";
  const f = await installFirstRegistration(
    await renewalFixture(joined ? "fixture".repeat(6) : undefined, {
      publisher: web2Publisher.address.toLowerCase() as Hex,
      postsHash: keccak256(postsCode),
    }),
  );
  const { draft, controller, clock, directoryState, transactionHash, chain } =
    f;
  // Put the cut behind wall time too, even for a fast run.
  if (!joined) clock.now -= 60;
  directoryState.safeTimestamp = directoryState.web2ObservedAt = BigInt(
    clock.now,
  );
  const cut = clock.now + firstGrantSeconds;
  const A = f.config("first", clock.now - 120, cut);
  const B = f.config("second", cut, cut + 3600);
  const a = A.registrations[0].body;
  const publisherPolicy = parsePolicyDocument(
    f.installed(A).body.publisherPolicy,
  );
  const consumed = structuredClone(draft.enrollment.operations);
  const b = B.registrations[0].body;
  const enrollment = parseEnrollment({
    schema: "pirate.hosted-enrollment/1",
    id: draft.enrollment.enrollmentId,
    inviteId: null,
    allowanceId: null,
    expiresAt: clock.now + (joined ? 10 : 15),
    policyHash: joined
      ? policyHash(publisherPolicy)
      : hashText("fixture policy"),
    noticeSha256: joined
      ? publisherPolicy.noticeSha256
      : hashText("fixture notice"),
    plan: a.registrationOriginal.plan,
  });
  draft.enrollment.operations = [];
  draft.authorization = {
    enrollment: enrollmentDocument(enrollment),
    controllerSignature: await controller.signTypedData(
      enrollmentTypedData(enrollment),
    ),
  };

  // The plan predates registration. Later safe views expose its binding,
  // transaction, configuration history and receipt without rewriting the plan.
  const {
    communityId,
    communityKey: _key,
    installationId: _installation,
    ...deployment
  } = draft.enrollment.profile;
  const tx = parseTransaction(a.registrationOriginal.rawTransaction);
  const safeHead = directoryState.safe;
  const registeredBlock = f.directoryRecords[0]!.block;
  directoryState.safe = 50n;
  directoryState.blockHashes.set(50n, hashText("before registration"));
  let registered = false;
  directoryState.originalHash = transactionHash;
  directoryState.from = chain.registrar;
  const client = chain.client;
  const authority: Web2ChainAuthority = {
    ...chain,
    deployment,
    client: {
      ...client,
      async getLogs(input: Parameters<PublicClient["getLogs"]>[0]) {
        if (input?.event?.name !== "CommunityBound")
          return client.getLogs(input);
        if (!registered) return [];
        const receipt = await client.getTransactionReceipt({
          hash: transactionHash,
        });
        return receipt.logs.filter((log) => log.logIndex === 1);
      },
      async getBlock(input: Parameters<PublicClient["getBlock"]>[0]) {
        const block = await client.getBlock(input);
        if (
          input &&
          "includeTransactions" in input &&
          input.includeTransactions &&
          registered &&
          "blockNumber" in input &&
          input.blockNumber === registeredBlock
        ) {
          return {
            ...block,
            transactions: [
              {
                ...tx,
                hash: transactionHash,
                input: tx.data,
                blockNumber: registeredBlock,
                blockHash: block.hash,
                transactionIndex: 0,
              },
            ],
          };
        }
        return block;
      },
      async getCode(input: Parameters<PublicClient["getCode"]>[0]) {
        return input.address === draft.deployment.posts.address
          ? postsCode
          : client.getCode(input);
      },
    } as unknown as PublicClient,
  };
  async function attachment(registration: typeof a) {
    const selection = selectionFor(registration);
    const { ownerWallet, policy, validFrom, expiresAt } = selection.grant;
    const authorization = {
      schema: "pirate.owner-publishing-authorization/2" as const,
      communityId,
      ownerWallet,
      policy,
      validFrom,
      expiresAt,
    };
    const signature = await controller.signTypedData(
      ownerAuthorizationTypedData(authorization, draft.configuration),
    );
    const body = {
      schema: "pirate.web2-publishing-attachment/1" as const,
      selection,
      authorization: { authorization, signature },
      custodyBindingDigest: f.custodyBindingDigest,
    };
    return { ...body, digest: hashJson(body) };
  }
  const first = await attachment(a);
  const initialMs = clock.now * 1000;
  let bound: Web2RuntimeBindingInputs | undefined;
  let providerCalls = 0;
  const denied = async (): Promise<never> => {
    providerCalls++;
    assert.fail("unexpected managed grant or signer call");
  };
  return {
    draft,
    joined,
    f,
    A,
    B,
    consumed,
    enrollment,
    publisherPolicy,
    authority,
    initialMs,
    first,
    get providerCalls() {
      return providerCalls;
    },
    capabilities: 0,
    get binding() {
      assert(bound);
      return bound;
    },
    async retainFirst(directory: string) {
      const journal = await createWeb2SigningJournal(directory);
      await journal.save({
        schema: "pirate.web2-signing-sidecar/1",
        selection: first.selection,
        authorization: first.authorization.authorization,
        accepted: first.authorization,
        custodyBindingDigest: first.custodyBindingDigest,
        attachmentPending: false,
        attachment: first,
      });
    },
    // Rebuild the signed bootstrap inputs on each open. Only the binder may
    // add community and activation bindings to this empty graph.
    async open(
      inputs: Web2InstallationHostInputs,
      sign: <T>(body: T) => SignedRecord<T>,
    ) {
      const { graph, requiredRoles, ...release } = inputs.release.body;
      const { directoryRuntimeBinding, ...template } = graph;
      const directory = join(inputs.planDirectory, "wizard");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const bootstrap: Web2RuntimeBindingInputs = {
        bootstrap: sign({
          ...release,
          schema: "pirate.linux-web2-bootstrap-release/1",
        }),
        policy: sign({
          schema: "pirate.web2-runtime-binding-policy/1",
          bootstrapArtifactDigest: release.artifactDigest,
          bootstrapSourceDigest: release.sourceDigest,
          installationId: graph.installationId,
          generation: 1,
          issuedAt: initialMs - 60000,
          expiresAt: initialMs + 3600000,
          origin: draft.origin,
          ...(joined
            ? {
                publisherCustody: {
                  keyReference: a.custody.keyReference,
                  generation: a.custody.generation,
                  publisher: draft.configuration.publisher,
                },
              }
            : {}),
          ...(inputs.privatePracticeTemplate
            ? {
                preassignedCommunityKey: draft.configuration.communityKey,
                privatePracticeTemplate: inputs.privatePracticeTemplate,
              }
            : {}),
          hostFingerprint: inputs.hostFingerprint,
          graph: template,
          target: inputs.target,
          ingress: inputs.ingress,
          currentAdmissionFile: inputs.currentAdmissionFile,
          bindingDirectory: inputs.planDirectory,
          nativeRuntimeDirectory: inputs.nativeRuntimeDirectory,
        }),
        trust: inputs.trust,
        lease: inputs.lease,
        now: inputs.now,
        chain: authority,
        publishing: {
          directory,
          publisher: { selected: denied, signEnrollment: denied },
          grants: { prepare: denied, attach: denied, reconcile: denied },
        },
        signRelease: registered ? denied : async (body) => sign(body),
        signApplicationRelease: registered
          ? denied
          : async (body) => sign(body),
        signAdmission: registered ? denied : async (body) => sign(body),
        signProfile: registered ? denied : inputs.signProfile,
      };
      bound = bootstrap;
      const host = await createWeb2BootstrapInstallation(bootstrap, directory);
      return {
        ...host.port,
        collector: host.collector,
        resumeOriginal: host.resumeOriginal,
        shutdownService: host.shutdownService,
      };
    },
    staleDirectory() {
      assert.equal(f.directoryRecords.length, 2);
      const second = f.directoryRecords.pop()!;
      return () => f.directoryRecords.push(second);
    },
    async revisionTwo(contract: Hex) {
      assert.equal(f.directoryRecords.length, 1);
      const first = f.directoryRecords[0];
      const c = {
        ...first.c,
        configurationRevision: 2,
        learningRecords: contract,
      };
      const bytes = new TextEncoder().encode(canonical(c)),
        pin = await preparePin(bytes, "application/json");
      f.directoryRecords.push({
        ...first,
        c,
        bytes,
        pin,
        block: first.block + 1n,
        origin: { ...first.origin, revision: 2n },
        chainConfig: {
          ...first.chainConfig,
          learningRecords: contract,
          sha256Digest: pin.sha256,
          uri: pin.uri,
        },
      });
      return pin;
    },
    second: await attachment(b),
    register(onChain = true) {
      registered = onChain;
      directoryState.safe = safeHead;
    },
    setNow(value: bigint) {
      clock.now = Number(value);
    },
    wrongPublisher: false,
    probes: 0,
    async readback(url: string, installation: Web2InstallationReadbackBinding) {
      this.probes++;
      const config = f.directoryRecords.at(-1)!.c;
      const message = installationReadbackMessage({
        enrollmentId: enrollment.id,
        config,
        installation,
        nonce: new URL(url, draft.origin).searchParams.get("nonce") as Hex,
      });
      const signer = this.wrongPublisher ? controller : web2Publisher;
      const signature = await signer.signTypedData(
        installationReadbackTypedData(config, message),
      );
      return {
        schema: "pirate.web2-installation-readback-response/1",
        configuration: config,
        proof: {
          schema: "pirate.web2-installation-readback/1",
          ...message,
          signature,
        },
      };
    },
  };
}
