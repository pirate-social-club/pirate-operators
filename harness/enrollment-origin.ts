// A review selects one registration to follow. Authority belongs to the
// entire stock service, including other eligible communities.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Hex } from "viem";
import { createJSON, installationReference, privateDirectory } from "../deploy/linux/backend-state.ts";
import { readPrivateJSON, verifyRecord, type SignedRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { publicIngressFrom } from "../deploy/linux/public-ingress.ts";
import { canonical, CommunityError, exact, hashJson, hashText, insist, integer, object } from "../packages/community/common.ts";
import { assertDeployment, policyHash } from "../packages/community/hosted-enrollment.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { parseWeb2ProfileDocument } from "../packages/community/web2-directory.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import { primaryRuntime, type PrimaryConfiguration } from "../services/hosted-primary-runtime.ts";
import { ledger, preflight, includedRegistration, safeRegistration, type LedgerPorts } from "./enrollment-origin-ledger.ts";
import { enforceFirstOpeningGuard, type FirstOpeningGuard } from "./first-opening-guard.ts";

/** `interrupted` after a change that broke off. Alchemy holds an unfinished state
 * while it is "broken". Once "emptied", a worthless value stands in place of the
 * key. No saved state has it, so only a removal of the key goes on from here. */
export interface WorkerState { versionId: string; armed: boolean; interrupted?: "broken" | "emptied" }
export interface OriginPorts extends LedgerPorts {
  primary: PrimaryConfiguration | null;
  target: { prefix: string; accountId: string; databaseId: string; workerId: string; packageDigest: Hex };
  inspect(): Promise<WorkerState>;
  change(armed: boolean, before: WorkerState, authorize: () => Promise<void>): Promise<void>;
  /** Disabled incremental arm-intent guard. No production provider supplies this field. */
  firstOpening?: FirstOpeningGuard;
}

// Use the Worker's public listing without verifier credentials. A disagreement
// must still allow removal under an existing review, even after an interruption.
function selectedPrimary(primary: OriginPorts["primary"], ingress: unknown, origin: string) {
  try {
    const signed = publicIngressFrom(ingress);
    const listed = primary !== null && primaryRuntime(primary, {}).primary.listed(origin);
    if (signed.origin === origin && (signed.tls.kind === "hns-primary") === listed) return listed;
  } catch { /* Missing or malformed authority cannot select either digest. */ }
  return null;
}

// The registrar claims a registration first and compares the server afterwards.
// After a refusal no command releases that claim, so compare before opening.
// Without an entry it refuses before the claim.
function approvesHost(primary: OriginPorts["primary"], ingress: unknown, origin: string) {
  const site = primary?.installations?.find(row => row.origin === origin);
  if (!site) return true;
  const { tls } = publicIngressFrom(ingress);
  return tls.kind === "hns-primary" && tls.placement?.ipv4 === site.ipv4 && tls.placement.ipv6 === site.ipv6 &&
    tls.placement.hostFingerprint === site.hostFingerprint && tls.entrance.allowedSpkiSha256.includes(site.spkiSha256);
}

async function selection(value: unknown, io: OriginPorts) {
  const v = object(value), body = object(v.preparation), p = io.policy;
  exact(v, ["hostInstallationId", "hostPolicy", "trust", "preparation"]);
  exact(body, ["profile", "config", "uri", "noticeSha256"]);
  exact(object(v.trust), ["keyId", "spki"]);
  const host = object(verifyRecord(v.hostPolicy as SignedRecord<unknown>, v.trust as TrustAnchor));
  const hostId = v.hostInstallationId;
  insist(typeof hostId === "string" && installationReference(hostId) && host.installationId === hostId &&
    host.schema === "pirate.web2-runtime-binding-policy/1" && object(host.graph).installationId === hostId &&
    object(host.target).installationId === hostId, "host_identity_changed");
  insist(typeof body.uri === "string" && body.noticeSha256 === p.noticeSha256 && p.maxBroadcastAttempts === 1,
    "registration_policy_changed");
  const plan = prepareWeb2Registration(parseWeb2ProfileDocument(body.profile), body.config, body.uri,
    p.registrar, BigInt(p.registrarRevision));
  assertDeployment(p, plan);
  const { config, profile } = plan;
  insist(config.app.origin === host.origin && (host.preassignedCommunityKey === undefined ||
    host.preassignedCommunityKey === profile.communityKey) && (host.publisherCustody === undefined ||
    object(host.publisherCustody).publisher === config.publisher), "host_selection_changed");
  const pin = await preparePin(new TextEncoder().encode(canonical(config)), "application/json");
  insist(pin.uri === plan.uri, "configuration_cid_mismatch");
  const enrollmentId = hashText("hosted-enrollment:" + plan.commitment);
  const binding = {
    scope: "service-wide", target: io.target, serviceOrigin: p.serviceOrigin,
    hostInstallationId: hostId, hostPolicyHash: hashJson(v.hostPolicy), issuerHash: hashJson(v.trust),
    origin: config.app.origin, communityId: profile.communityId, communityKey: profile.communityKey,
    directoryInstallationId: profile.installationId, directory: profile.directory, chainId: profile.chainId,
    controller: config.controller, publisher: config.publisher, configUri: plan.uri, configurationSha256: pin.sha256,
    registrar: p.registrar, registrarRevision: p.registrarRevision, policyHash: policyHash(p),
    noticeSha256: p.noticeSha256, commitment: plan.commitment, enrollmentId,
  };
  function live() {
    const now = io.now() * 1000;
    insist(typeof host.issuedAt === "number" && Number.isSafeInteger(host.issuedAt) && host.issuedAt <= now &&
      typeof host.expiresAt === "number" && Number.isSafeInteger(host.expiresAt) && host.expiresAt > now,
      "host_policy_inactive");
  }
  return { binding, plan, enrollmentId, live, primary: selectedPrimary(io.primary, host.ingress, config.app.origin),
    approved: () => approvesHost(io.primary, host.ingress, config.app.origin) };
}

type Binding = Awaited<ReturnType<typeof selection>>["binding"];
type Pending = { nonce: number; requestHash: Hex };
type Preview = { binding: Binding; before: WorkerState; pending: Pending | null; nonce: number; originalHash: Hex | null };
type Readback = Awaited<ReturnType<typeof safeRegistration>>;
type Safe = NonNullable<Readback["registration"]>;
type Witness = Awaited<ReturnType<typeof includedRegistration>> &
  { review: Hex; armedVersionId?: string; disarmedVersionId?: string };

function diagnostic(state: Awaited<ReturnType<typeof ledger>>, limit: number,
  observation: Readback["observation"], priorEvidence: string | null) {
  const { holds } = state;
  insist(holds, "registration_holds_missing");
  const otherPending = integer(state.competing, 0, Number.MAX_SAFE_INTEGER);
  const handoff: string[] = [];
  if (observation !== "safe" && state.original) handoff.push("original");
  if (otherPending) handoff.push("other-pending");
  if (holds.unmatched) handoff.push("unmatched-hold");
  if (holds.coverage === "incomplete") handoff.push("incomplete-coverage");
  if (holds.count && !handoff.length) handoff.push("pending-hold");
  if (observation !== "safe" && !handoff.length) handoff.push("registration");
  return { state: state.state, remainingAttempts: limit - integer(state.attempts, 0, limit),
    authorizationExpiresAt: state.prepared?.expiresAt ?? null, observation,
    receiptRecorded: state.receipt !== null, priorEvidence, otherPending, holds, handoff };
}

type Report = { binding: Binding; review: Hex; phase: string; pending: Pending | null; originalHash: Hex | null;
  registration?: Safe; inclusionFile?: string; diagnostic?: ReturnType<typeof diagnostic> };

/** Before a registration. An unfinished change would only be refused at opening, after approval 1. */
export async function settledService(io: Pick<OriginPorts, "inspect">): Promise<WorkerState> {
  const state = await io.inspect();
  insist(!state.interrupted, "enrollment_change_interrupted");
  return state;
}

export async function runOrigin(directory: string, input: unknown, io: OriginPorts,
  action: string, reviewed?: string): Promise<Report> {
  await privateDirectory(directory);
  insist(["plan","arm-service","observe","observe-inclusion","diagnose","disarm"].includes(action) && (action === "plan") === (reviewed === undefined),
    "origin_action_invalid");
  const selected = await selection(input, io), { binding } = selected;
  if (action !== "disarm") insist(selected.primary !== null, "host_selection_changed");
  if (action === "plan" || action === "arm-service") insist(selected.approved(), "approved_site_mismatch");
  async function read<T>(name: string) {
    try { return await readPrivateJSON<T>(join(directory, name + ".json")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  async function remember(name: string, value: unknown) {
    const saved = await read(name);
    if (saved !== null) insist(canonical(saved) === canonical(value), "origin_evidence_changed");
    else if (action !== "diagnose") await createJSON(directory, name, value);
  }
  let preview = await read<Preview>("preview");
  const justPlanned = !preview;
  if (action === "plan" && !preview) {
    const before = await settledService(io);
    insist(!before.armed, "service_already_armed");
    const state = await ledger(io, selected);
    if (!state.original) selected.live();
    const nonce = state.original?.nonce ?? await preflight(io, selected, state);
    preview = { before, binding, pending: state.pending, nonce, originalHash: state.original?.transactionHash ?? null };
    await remember("preview", preview);
  }
  insist(preview && canonical(preview.binding) === canonical(binding) && !preview.before.armed, "origin_preview_changed");
  const review = hashJson(preview);
  insist(action === "plan" || review === reviewed, "origin_review_required");
  const { before, pending, nonce, originalHash } = preview;
  const report = (phase: string): Report => ({ binding, review, pending, phase, originalHash });
  const check = async (expected: WorkerState) =>
    insist(canonical(await io.inspect()) === canonical(expected), "enrollment_worker_changed");
  const started = await read<{ review: string }>("arm-intent");
  const closing = await read<{ review: string }>("disarm-intent");
  const closed = await read<WorkerState>("disarmed");
  if (action === "plan") {
    insist(!started && !closing && !closed, "existing_operation_requires_observation");
    // A plan made just now has looked already. Opening looks again itself.
    if (!justPlanned) {
      await check(before);
      if (selected.primary && !originalHash) {
        const current = await ledger(io, selected);
        insist(current.state !== "claim-unresolved", "registration_claim_unresolved");
        insist(!current.original && canonical(current.pending) === canonical(pending), "registrar_original_changed");
      }
    }
    return report(originalHash ? "observe-only" : "disarmed");
  }
  // A journal witness can survive a rollback. Point to it as history only.
  async function priorEvidence(hash: Hex | undefined, registration: (Safe & { review: Hex }) | null) {
    const name = registration ? "registration.json" : (await readdir(directory))
      .filter(file => /^inclusion(?:-[1-9][0-9]*)?\.json$/.test(file))
      .sort((a, b) => a.length - b.length || a.localeCompare(b)).at(-1);
    if (!name) return null;
    const saved = registration ?? await read<Witness>(name.slice(0, -5));
    insist(hash && saved?.review === review && saved.transactionHash === hash, "origin_evidence_changed");
    return name;
  }
  async function observe(removed: boolean): Promise<Report> {
    const registration = await read<Safe & { review: Hex }>("registration");
    const state = await ledger(io, selected, action === "diagnose");
    if (originalHash) insist(state.original?.transactionHash === originalHash, "registration_original_changed");
    if (pending) insist(canonical(state.pending) === canonical(pending), "planned_original_changed");
    if (state.pending) await remember("pending", { review, ...state.pending });
    else insist(!await read("pending"), "registration_original_missing");
    if (state.original) await remember("original", { review, transactionHash: state.original.transactionHash });
    else insist(!await read("original"), "registration_original_missing");
    const { observation, registration: safe } = await safeRegistration(io, state, action === "diagnose").catch(error => {
      if (action !== "diagnose" || error instanceof CommunityError) throw error;
      return { observation: "unavailable", registration: null } as const;
    });
    if (registration && safe) {
      insist(registration.review === review && registration.transactionHash === safe.transactionHash &&
        registration.blockHash === safe.blockHash && registration.nonce === safe.nonce, "safe_registration_changed");
    }
    if (action === "diagnose") {
      const details = diagnostic(state, io.policy.maxBroadcastAttempts, observation,
        await priorEvidence(state.original?.transactionHash, registration));
      return { ...report(details.handoff.length ? "unresolved" : "confirmed"), diagnostic: details,
        pending: state.pending, originalHash: state.original?.transactionHash ?? null, registration: safe ?? undefined };
    }
    if (!safe) {
      insist(!registration, "safe_registration_no_longer_confirmed");
      return { ...report(state.state === "consumed" ? "confirming" : state.state), pending: state.pending };
    }
    if (!registration) await remember("registration", { review, ...safe });
    return { ...report(removed ? "closed" : "safe"), pending: state.pending, registration: safe };
  }
  /** From the start of the change on, the removal may or may not have reached the
   * service. Only a later look at the service can say that it is closed. */
  async function remove(serving: WorkerState) {
    let sent = false;
    try {
      await io.change(false, serving, async () => {
        await check(serving);
        if (!await read("disarm-intent")) await createJSON(directory, "disarm-intent", { review });
        sent = true;
      });
    } catch (error) {
      insist(!sent, "disarm_outcome_unknown");
      throw error;
    }
  }
  async function contained(changed: WorkerState): Promise<Report> {
    insist((await read<{ review: string }>("disarm-intent"))?.review === review, "missing_disarm_intent");
    const after = await io.inspect();
    // Unfinished, or the same version with the key. The removal can be repeated.
    insist(!after.interrupted && canonical(after) !== canonical(changed), "disarm_outcome_unknown");
    insist(!after.armed && after.versionId !== changed.versionId && after.versionId !== before.versionId,
      "disarm_outcome_unknown_do_not_retry");
    await remember("disarmed", after);
    // Removal succeeded independently of D1/RPC availability. Never reuse
    // a stale receipt as fresh evidence of successful registration.
    try {
      const observed = await observe(true);
      if (observed.phase === "closed") return observed;
    } catch { /* Run observe again to diagnose the outstanding registration. */ }
    return report("contained");
  }
  if (action === "observe-inclusion") {
    // Readable while the service is still open, so that closing can run beside
    // the next steps. A removal that has started must be verified first.
    const armed = await read<WorkerState>("armed");
    insist(!originalHash && started?.review === review && armed?.armed && armed.versionId !== before.versionId,
      "verified_disarm_required");
    if (closing || closed) insist(closing?.review === review && closed && !closed.armed &&
      closed.versionId !== before.versionId && closed.versionId !== armed.versionId, "verified_disarm_required");
    const serving = closed ?? armed;
    await check(serving);
    const state = await ledger(io, selected);
    const included = await includedRegistration(io, state, nonce);
    if (pending) insist(canonical(pending) === canonical(state.pending), "planned_original_changed");
    await check(serving);
    await remember("pending", { review, ...state.pending });
    await remember("original", { review, transactionHash: included.transactionHash });
    // Every witness is kept. A later one may only follow a replaced block of
    // the same transaction. The last file is the current witness. It names the
    // version that served when it was first read.
    const witness: Witness = { review, ...included,
      ...(closed ? { disarmedVersionId: closed.versionId } : { armedVersionId: armed.versionId }) };
    const original = ({ blockNumber: _n, blockHash: _h, armedVersionId: _a, disarmedVersionId: _d, ...rest }: Witness) => canonical(rest);
    let name = "inclusion", saved = await read<Witness>(name);
    for (let n = 2; saved; n++) {
      insist(original(saved) === original(witness), "origin_evidence_changed");
      if (saved.blockHash === witness.blockHash && saved.blockNumber === witness.blockNumber) break;
      insist((await io.client.getBlock({ blockNumber: BigInt(saved.blockNumber) })).hash !== saved.blockHash,
        "origin_evidence_changed");
      saved = await read<Witness>(name = "inclusion-" + n);
    }
    if (!saved) await remember(name, witness);
    return { ...report("included"), pending: state.pending, inclusionFile: name + ".json" };
  }
  // One pass only, after removal or from a disarmed observe-only plan.
  if (action === "diagnose" && !originalHash) {
    insist(started?.review === review && closing?.review === review && closed &&
      !closed.armed && !closed.interrupted && closed.versionId !== before.versionId, "verified_disarm_required");
    await check(closed);
    return observe(true);
  }
  if (originalHash) {
    insist((action === "observe" || action === "diagnose") && !started && !closing && !closed, "observe_original_only");
    await check(before);
    return observe(true);
  }
  if (action === "arm-service") {
    insist(!closing && !closed, "registration_window_closed");
    if (!started) {
      // The look at the service is the last thing before the change, below.
      await io.change(true, before, async () => {
        selected.live();
        const current = await ledger(io, selected);
        insist(await preflight(io, selected, current) === nonce &&
          canonical(current.pending) === canonical(pending), "registrar_original_changed");
        await check(before);
        if (io.firstOpening !== undefined) {
          await enforceFirstOpeningGuard(io.firstOpening, io, selected, preview, review);
        }
        // This durable boundary is immediately before the only apply.
        await createJSON(directory, "arm-intent", { review });
      });
    }
  }
  insist((await read<{ review: string }>("arm-intent"))?.review === review, "missing_arm_intent");
  let armed = await read<WorkerState>("armed");
  const known = armed !== null;
  const live = action === "disarm" && !closed ? await io.inspect() : undefined;
  if (live?.interrupted) {
    // The change broke off, so nobody knows what it did. Removing the key is
    // right in every case, and leaves a state that the next plan can start from.
    // It takes two changes, and a break between them goes on here as well.
    if (!armed && live.armed) await remember("armed", armed = { versionId: live.versionId, armed: true });
    let state = live;
    for (let n = 0; state.interrupted && n < 2; n++) {
      await remove(state);
      state = await io.inspect();
    }
    return contained(live);
  }
  // Without `armed`, a break was closed before the key was ever in the service.
  if (!armed && !closed) {
    armed = await io.inspect();
    insist(armed.armed && !armed.interrupted && armed.versionId !== before.versionId, "arm_outcome_unknown_do_not_retry");
    await remember("armed", armed);
  }
  insist(armed ? armed.armed && armed.versionId !== before.versionId : closed, "armed_version_invalid");
  if (action === "arm-service") {
    // Without a record of an earlier start, the look above was this one.
    if (known) await check(armed!);
    return report("armed");
  }
  if (action === "disarm") {
    // Containment must remain available even with no RPC, no D1 or an
    // expired installation. Never report registration merely from removal.
    // Removing the key again is harmless. If an earlier removal never reached
    // the service, the same version still serves with the key.
    if (armed && (!closing || canonical(await io.inspect()) === canonical(armed))) {
      await check(armed);
      await remove(armed);
    }
    return contained(armed ?? before);
  }
  await check((closed ?? armed)!);
  return observe(!!closed);
}
