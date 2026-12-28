import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import type { ReturnHold } from "../../services/return-hold-file.ts";
import type { ReturnReleaseCheck } from "./community-return-plan.ts";
import { canonicalDigest } from "./installed-records.ts";
import { primaryPlacement, type PrimaryPlacement } from "./primary-admission.ts";
import { requireHostIdentities, type HostIdentities } from "./web2-host-keys.ts";
import type { Web2HostProvisionConfig } from "./web2-host-provision.ts";
import type { PlaceReturn } from "./web2-host-return.ts";
import { requirePrivateWriter, selectsPaidLive, validateWeb2LivePolicy, type PrivateWriter } from "./web2-live-release.ts";

type Checkpoint = {
  writerSha256: string; batchesSha256: string; accountingSha256: string; usageSha256: string;
};

// Preconditions for comparison only. No source for these independent observations exists in setup.
// The loss checkpoint and complete history must include activity after the copy. Each closed order
// must link the original payment, broadcast, dispatch, usage and final closure. No right is restored.
interface Observations {
  identities: HostIdentities; originalDigest: string; policySha256: string;
  attemptSha256: string; returnId: string; destination: PrimaryPlacement; writer: PrivateWriter;
  atLoss: Checkpoint; surviving: Checkpoint;
  history: {
    kind: "unused" | "reconciled"; throughLossSha256: string; obligationsSha256: string;
    orders: number; closed: number; unresolved: number; reservations: number; consumed: number;
  };
}

const refused = "private_live_return_refused";
const digest = (value: unknown) => typeof value === "string" && /^(?!0{64}$)[a-f0-9]{64}$/.test(value);

// Only available at guarded finish, after checkHold() and before settlement.
// The host must independently verify the attempt and approved placement.
// Never take these values from the request, copy, observations or decision.
interface CurrentReturn {
  hold: ReturnHold; attemptSha256: string; destination: PrimaryPlacement;
}

/** Compare independently verified proofs only. Never accept them from PlaceReturn
 * or the provision. Setup has no current hold and must always refuse. */
export function checkPrivateLiveDisposition(candidate: {
  input: PlaceReturn; policy: Web2HostProvisionConfig["bindingPolicyBody"]; savedIpv4: string;
  release: ReturnReleaseCheck; releaseSha256: string;
}, observed: Observations | undefined, decision: unknown, current?: CurrentReturn) {
  assert(observed && current?.hold, refused);
  const { input, policy, savedIpv4, release, releaseSha256 } = candidate;
  const { copySha256, sourceHead, hostname, oldServer, serverIpv4 } = input;
  const { identities, originalDigest, policySha256, history, atLoss: checkpoint } = observed;
  const { attemptSha256, hold: { returnId } } = current;
  assert(isDeepStrictEqual(current.hold, { schema: "pirate.community-return-hold/1", copySha256, returnId }) &&
    observed.attemptSha256 === attemptSha256 && observed.returnId === returnId &&
    isDeepStrictEqual(observed.destination, current.destination), refused);
  assert(release.ok === true && !release.warning && !release.copyReleaseState &&
    typeof sourceHead === "string" && /^[a-f0-9]{40}$/.test(sourceHead) &&
    sourceHead === release.copyRelease && sourceHead === release.thisRelease &&
    [copySha256, releaseSha256, originalDigest, policySha256, attemptSha256, returnId].every(digest), refused);

  const { live, ingress } = policy;
  requireHostIdentities(identities, hostname);
  assert(input.hostnameMode === "hns-primary" && input.hnsHostname === undefined &&
    policySha256 === canonicalDigest(policy) && policy.origin === "https://" + hostname &&
    policy.installationId === policy.graph.installationId && policy.graph.durableScope === identities.durableScope &&
    policy.preassignedCommunityKey === identities.communityKey && policy.publisherCustody?.publisher === identities.addresses.publisher &&
    ingress.tls.kind === "hns-primary" && selectsPaidLive(live), refused);
  validateWeb2LivePolicy(live);
  const prior = primaryPlacement(ingress.tls.placement), destination = primaryPlacement(observed.destination);
  assert(prior.ipv4 === savedIpv4 && savedIpv4 === oldServer && prior.hostFingerprint === policy.hostFingerprint &&
    destination.ipv4 === serverIpv4 && serverIpv4 !== oldServer && destination.ipv6 === prior.ipv6 &&
    digest(destination.hostFingerprint) && destination.hostFingerprint !== prior.hostFingerprint, refused);
  const previous = requirePrivateWriter(live.privateWriter, oldServer);
  const writer = requirePrivateWriter(observed.writer, serverIpv4);
  assert(previous.serviceHash === identities.swarmTokenSha256 && previous.feedOwner === identities.addresses["live-feed"] &&
    writer.feedOwner === previous.feedOwner, refused);

  assert(Object.keys(checkpoint).sort().join() === "accountingSha256,batchesSha256,usageSha256,writerSha256" &&
    Object.keys(history).sort().join() === "closed,consumed,kind,obligationsSha256,orders,reservations,throughLossSha256,unresolved" &&
    [checkpoint.writerSha256, checkpoint.batchesSha256, checkpoint.accountingSha256,
      checkpoint.usageSha256, history.throughLossSha256, history.obligationsSha256].every(digest) &&
    isDeepStrictEqual(checkpoint, observed.surviving) && history.unresolved === 0 &&
    Number.isSafeInteger(history.orders) && history.orders === history.closed &&
    [history.reservations, history.consumed].every(n => Number.isSafeInteger(n) && n >= 0) &&
    (history.kind === "unused" && history.orders === 0 && history.reservations === 0 && history.consumed === 0 ||
      history.kind === "reconciled" && history.orders > 0), refused);
  assert(isDeepStrictEqual(decision, { copySha256, sourceHead, releaseSha256, originalDigest, policySha256,
    identitiesSha256: canonicalDigest(identities), destination, writer, attemptSha256, returnId, checkpoint, history }), refused);
  return history.kind;
}
