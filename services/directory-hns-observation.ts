import type { Address, Hex, PublicClient } from "viem";
import { canonical, hashText, token } from "../packages/community/common.ts";
import {
  createHnsControlObserver, DEFAULT_PROBE_TIMEOUT_MS,
  type CreateHnsControlObserverOptions, type HnsControlProbeResult, type HnsParentDsRecord,
  type HnsParentObservationLike, type HnsProbeContext, type HnsTrackTarget,
} from "../packages/community/directory-verification-recheck.ts";
import { directoryV3Abi } from "../packages/community/web2-directory.ts";

export interface HnsObservationRequest extends HnsProbeContext {
  readonly safeBlockHash: Hex;
  readonly verifier: Address;
  readonly controller: Address;
  readonly controllerRevision: bigint;
  readonly challenge: string;
  readonly issuedAtMs: number;
  readonly deadlineMs: number;
}

export interface HnsObservationSource extends Omit<CreateHnsControlObserverOptions, "client"> {
  // In-process reader. Return the exact frozen request with a fresh independent
  // parent read. Never deserialize a request or a control verdict from the site.
  readonly readIndependent: (request: HnsObservationRequest) => Promise<Readonly<{
    request: HnsObservationRequest;
    observedAtMs: number;
    parent: HnsParentObservationLike;
  }> | undefined>;
}

function validDs(ds: HnsParentDsRecord): boolean {
  return Number.isInteger(ds.keyTag) && ds.keyTag >= 0 && ds.keyTag <= 65535 &&
    Number.isInteger(ds.algorithm) && ds.algorithm > 0 && ds.algorithm <= 255 &&
    (ds.digestType === 2 || ds.digestType === 4) && typeof ds.digest === "string" &&
    ds.digest.length === (ds.digestType === 2 ? 64 : 96) && /^[0-9a-f]+$/i.test(ds.digest);
}

async function corroborateParent(source: HnsObservationSource, request: HnsObservationRequest) {
  try {
    const [parent, reply] = await Promise.all([
      source.observeParent(request.tld),
      source.readIndependent(request).then(reply => {
        // A slower parent read must not make a future-dated reply valid.
        const receivedAtMs = Date.now();
        return reply && reply.observedAtMs <= receivedAtMs && receivedAtMs < request.deadlineMs
          ? reply : undefined;
      }),
    ]);
    const now = Date.now();
    if (!reply || reply.request !== request || !Number.isSafeInteger(reply.observedAtMs) ||
        reply.observedAtMs < request.issuedAtMs || reply.observedAtMs > now || now >= request.deadlineMs) {
      throw new Error();
    }
    // Compare complete snapshots, including DS digests, before the standard
    // observer can interpret a missing root or tag as loss of control.
    const snapshot = structuredClone(parent);
    if (snapshot.synced === true && snapshot.rootExists === true && snapshot.nameState === "CLOSED" &&
        Array.isArray(snapshot.dsRecords) && snapshot.dsRecords.length > 0 && snapshot.dsRecords.every(validDs) &&
        canonical(snapshot) === canonical(reply.parent)) return snapshot;
  } catch {
    // Reader errors can contain private transport details.
  }
  throw new Error("hns_independent_unavailable");
}

type RecheckResult = Exclude<HnsControlProbeResult, { kind: "confirmed_loss" }>;
const unavailable = (reason: string) => ({ kind: "unavailable" as const, reason });

export function createHnsAttachmentRecheck(
  client: PublicClient, verifier: Address, source: HnsObservationSource,
): NonNullable<HnsTrackTarget["recheckAttachment"]> {
  return async (context, state) => {
    const { profile, registry, expectedNamespaceId, safeBlockNumber } = context;
    const { community, origin, hns, safeBlockHash } = state;
    const { proof } = hns;
    // The parent does not establish a fresh controller delegation. Only
    // corroborate an existing attestation, never issue or revoke one here.
    if (hns.authority.verifier.toLowerCase() !== verifier ||
        community.registry.toLowerCase() !== registry || community.tldHash !== hashText(context.tld) ||
        proof.registry.toLowerCase() !== registry || proof.namespaceId !== expectedNamespaceId ||
        proof.controllerRevision !== origin.controllerRevision) {
      return unavailable("hns_current_attachment_required");
    }

    const issuedAtMs = Date.now();
    const request = Object.freeze({
      ...context, safeBlockHash, verifier, controller: community.configuration.controller,
      controllerRevision: origin.controllerRevision, challenge: token(), issuedAtMs,
      deadlineMs: issuedAtMs + DEFAULT_PROBE_TIMEOUT_MS,
    });
    const check = async (): Promise<RecheckResult> => {
      const binding = await client.readContract({
        address: profile.directory, abi: directoryV3Abi, functionName: "getBinding",
        args: [profile.communityId], blockNumber: safeBlockNumber,
      });
      if (binding.communityKey !== profile.communityKey || binding.installationId !== profile.installationId) {
        return unavailable("hns_binding_mismatch");
      }
      const observe = createHnsControlObserver({
        client,
        observeParent: () => corroborateParent(source, request),
        async readNamespaceAuthorization(input) {
          try {
            const auth = structuredClone(await source.readNamespaceAuthorization(input));
            if (auth?.active === true && Array.isArray(auth.expectedDsKeyTags) && auth.expectedDsKeyTags.length &&
                auth.authorizationHash === proof.namespaceAuthorizationHash &&
                auth.authorizationRevision === proof.namespaceAuthorizationRevision) return auth;
          } catch {
            return undefined;
          }
        },
      });
      const result = await observe(context);
      if (result.kind === "unavailable") return result;
      if (result.kind !== "verified" || result.hnsHeight < proof.hnsHeight ||
          (result.hnsHeight === proof.hnsHeight && result.hnsBlockHash !== proof.hnsBlockHash)) {
        return unavailable("hns_observation_disagreement");
      }
      const block = await client.getBlock({ blockNumber: safeBlockNumber });
      const now = Date.now();
      if (block.number !== safeBlockNumber || block.hash !== safeBlockHash ||
          block.timestamp !== context.safeBlockTimestamp || now < issuedAtMs || now >= request.deadlineMs) {
        return unavailable("hns_observation_stale");
      }
      return result;
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        check(),
        new Promise<RecheckResult>(resolve => {
          timer = setTimeout(() => resolve(unavailable("hns_observation_timeout")), DEFAULT_PROBE_TIMEOUT_MS);
        }),
      ]);
    } catch {
      return unavailable("hns_observation_unavailable");
    } finally {
      clearTimeout(timer);
    }
  };
}
