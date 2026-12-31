/** First managed publishing import while the original Wizard and key agent
 * both own their leases. No credential or authority is supplied by the browser. */
import { createHmac, timingSafeEqual } from "node:crypto";
import { lstat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import type { Hex } from "viem";
import { canonical, exact, hashJson, hashText, insist, object } from "../../packages/community/common.ts";
import { managedDigest, type ManagedPublishingRegistration } from "../../packages/release/managed-publishing-admission.ts";
import { requireOwnerGrantTime, type OwnerBudgetGrant } from "../../packages/release/owner-grant.ts";
import { privateDirectory, type OperationLease } from "./backend-state.ts";
import { canonicalPublicKeyIdentity, readPrivateJSON, readPrivateText, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import { preflightDestination, recordBytes, remember } from "./web2-managed-record.ts";
import { authenticateInstalledWeb2ManagedServiceInputs, type InstalledWeb2ManagedServiceInputs } from "./web2-managed-service-inputs.ts";

export interface AttendedGate {
  managedInputsFile: string;
  inputsTrust: TrustAnchor;
}

export interface AttendedReceiver extends AttendedGate {
  schema: "pirate.attended-managed-import/1";
  installationId: string;
  planDigest: string;
  registrationHash: Hex;
  credential: ManagedPublishingRegistration["credential"];
  sealDigest: Hex;
}
interface Request {
  receiver: AttendedReceiver;
  packet: { commitment: Hex; initialized: Hex; record: SignedRecord<InstalledWeb2ManagedServiceInputs> };
  approval: Hex;
}

const bound = 16 * 1024 ** 2;
const requestFile = (file: string) => file + ".attended-request";
const proofFile = (file: string) => file + ".attended-proof";

export async function validateAttendedGate(gate: AttendedGate) {
  exact(object(gate), ["managedInputsFile", "inputsTrust"]);
  exact(object(gate.inputsTrust), ["keyId", "spki"]);
  canonicalPublicKeyIdentity(gate.inputsTrust);
  const file = gate.managedInputsFile;
  insist(typeof file === "string" && isAbsolute(file) && resolve(file) === file && file !== "/",
    "install_receiver_changed", 409);
  await privateDirectory(dirname(file));
}

async function exists(file: string) {
  try { await lstat(file); return true; }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; return false; }
}

function inspect(request: Request, gate: AttendedGate, installationId: string) {
  exact(object(request), ["receiver", "packet", "approval"]);
  const { receiver, packet, approval } = request;
  exact(object(receiver), ["schema", "installationId", "inputsTrust", "managedInputsFile",
    "credential", "planDigest", "registrationHash", "sealDigest"]);
  exact(object(packet), ["commitment", "initialized", "record"]);
  insist(receiver.schema === "pirate.attended-managed-import/1" && receiver.installationId === installationId &&
    receiver.managedInputsFile === gate.managedInputsFile && canonical(receiver.inputsTrust) === canonical(gate.inputsTrust) &&
    /^[a-f0-9]{64}$/.test(receiver.planDigest) && hashJson(receiver) === approval &&
    hashJson(packet) === receiver.sealDigest, "install_receiver_changed", 409);
  managedDigest(packet.commitment);
  managedDigest(packet.initialized);
  const { body, r } = authenticateInstalledWeb2ManagedServiceInputs(packet.record, gate.inputsTrust, installationId);
  insist(body.managedProfileGeneration === 1 && body.managedProfileHash &&
    r.registrationOriginal.transactionHash === receiver.registrationHash &&
    r.credential.keyReference === "service-auth" && r.credential.generation === 1 &&
    canonical(r.credential) === canonical(receiver.credential), "install_role_changed", 409);
  // Bind the operator receipt to the explicit attended approval. It is never a
  // claim that the stopped-service handback or a service restart occurred.
  const receipt = { commitment: packet.commitment, sealDigest: receiver.sealDigest,
    handbackDigest: approval, recordDigest: hashJson(packet.record), credentialDigest: hashJson(r.credential) };
  return { request, r, body, receipt };
}

async function pendingImport(gate: AttendedGate, installationId: string) {
  const path = requestFile(gate.managedInputsFile);
  if (!await exists(path)) return;
  return inspect(await readPrivateJSON<Request>(path, bound), gate, installationId);
}
export async function firstImport(gate: AttendedGate, installationId: string) {
  if (!await exists(gate.managedInputsFile)) return pendingImport(gate, installationId);
}
type CheckDelivery = (record: Request["packet"]["record"]) => void;
/** The limits and dates in the record this host already holds. It reads only. */
export async function installedPublishingTerms(gate: AttendedGate, installationId: string, check: CheckDelivery): Promise<OwnerBudgetGrant> {
  const record = await readPrivateJSON<Request["packet"]["record"]>(gate.managedInputsFile, bound);
  const { r } = authenticateInstalledWeb2ManagedServiceInputs(record, gate.inputsTrust, installationId);
  check(record);
  return r.grant;
}
/** What the paired page may show: the delivered limits and dates, or that none
 * have arrived. It reads only, and accepts and saves nothing. A packet that
 * cannot be authenticated throws, and every check runs again when it is admitted. */
export async function publishingDelivery(gate: AttendedGate, installationId: string, check: CheckDelivery): Promise<"waiting" | OwnerBudgetGrant> {
  if (await exists(gate.managedInputsFile)) return installedPublishingTerms(gate, installationId, check);
  const staged = await pendingImport(gate, installationId);
  if (!staged) return "waiting";
  check(staged.request.packet.record);
  return staged.r.grant;
}
type Import = NonNullable<Awaited<ReturnType<typeof pendingImport>>>;

export async function attendedCommand(action: "stage-attended" | "read-attended", receiver: AttendedReceiver,
  approval: Hex, file: string, expected: Hex) {
  const { managedInputsFile, inputsTrust, installationId } = receiver;
  const gate = { managedInputsFile, inputsTrust };
  await validateAttendedGate(gate);
  const packet = await readPrivateJSON<Request["packet"]>(file, bound);
  const request = { receiver, packet, approval };
  const { r, receipt } = inspect(request, gate, installationId);
  insist(expected === receiver.sealDigest, "install_receiver_changed", 409);
  const path = requestFile(managedInputsFile), proof = proofFile(managedInputsFile);
  insist(recordBytes(request).length <= bound, "install_receiver_changed", 409);
  if (action === "stage-attended") {
    requireOwnerGrantTime(r.grant);
    if (!await exists(path)) insist(!await exists(managedInputsFile) && !await exists(proof), "install_destination_conflict", 409);
    await preflightDestination(path, recordBytes(request));
    // Provisioning keeps the signed host binding beside the managed file.
    // Never take a policy, practice address or host issuer from the delivery.
    const backend = resolve(dirname(managedInputsFile), "backend.json");
    if (await exists(backend)) {
      const { checkStagingPolicy } = await import("./web2-production-bootstrap.ts");
      checkStagingPolicy(await readPrivateJSON(backend, bound), receiver, packet.record);
    } else {
      insist(!Object.hasOwn(packet.record.body, "collector"), "collector_host_policy_required", 409);
    }
    await remember(path, request);
    return { sealDigest: expected, admitted: false };
  }
  insist(await exists(path) && await exists(proof) && await exists(managedInputsFile), "install_receipt_unavailable", 409);
  insist(await readPrivateText(path, bound) === canonical(request) + "\n", "install_delivery_changed", 409);
  const saved = await readPrivateJSON<{ receipt: typeof receipt; mac: string }>(proof);
  insist(canonical(saved.receipt) === canonical(receipt) && /^[a-f0-9]{64}$/.test(saved.mac) &&
    await readPrivateText(managedInputsFile, bound) === canonical(packet.record) + "\n", "install_delivery_changed", 409);
  return receipt;
}

// Only called from the authenticated agent socket. A digest probe never
// returns the role. Normal secret reads require the accepted proof *and*
// the installed record. The proof binds the complete pending packet via
// its seal and the original administrator-reviewed receiver commitment.
export async function verifyAttendedRole(gate: AttendedGate, installationId: string,
  bytes: Uint8Array, probe?: Hex) {
  const proposed = await pendingImport(gate, installationId);
  insist(proposed, "install_handover_required", 409);
  const { request, r } = proposed;
  requireCredential(proposed, bytes);
  if (probe !== undefined) {
    insist(request.approval === probe, "install_receiver_changed", 409);
    requireOwnerGrantTime(r.grant);
    return proofMac(proposed, bytes).toString("hex");
  }
  insist(await exists(proofFile(gate.managedInputsFile)) && await exists(gate.managedInputsFile), "install_handover_required", 409);
  requireProof(proposed, bytes, await readPrivateJSON<Proof>(proofFile(gate.managedInputsFile)));
  requireRecord(proposed, await readPrivateJSON<Request["packet"]["record"]>(gate.managedInputsFile, bound), gate, installationId);
}

interface Proof { receipt: Import["receipt"]; mac: string }
function requireCredential({ r }: Import, bytes: Uint8Array) {
  const credential = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  insist(/^[A-Za-z0-9_-]{43}$/.test(credential) && hashText(credential) === r.credential.sha256, "install_role_changed", 409);
}
// The socket authentication key is shared with the client. It cannot
// authorize an import by itself or invalidate one during channel rotation.
const proofMac = ({ receipt }: Import, bytes: Uint8Array) =>
  createHmac("sha256", bytes).update("pirate.attended-proof/1\0").update(canonical(receipt)).digest();
function requireProof(proposed: Import, bytes: Uint8Array, saved: Proof) {
  insist(canonical(saved.receipt) === canonical(proposed.receipt) && /^[a-f0-9]{64}$/.test(saved.mac) &&
    timingSafeEqual(proofMac(proposed, bytes), Buffer.from(saved.mac, "hex")), "install_delivery_changed", 409);
}
function requireRecord(proposed: Import, current: Request["packet"]["record"], gate: AttendedGate, installationId: string) {
  const { r } = proposed, active = authenticateInstalledWeb2ManagedServiceInputs(current, gate.inputsTrust, installationId);
  // A later signed profile may retain the same credential. The service
  // continues to enforce renewal and activation generation independently.
  insist(active.body.managedProfileGeneration && active.body.managedProfileHash &&
    canonical(active.r.credential) === canonical(r.credential) &&
    canonical(active.body.serviceTrust) === canonical(proposed.body.serviceTrust) &&
    canonical(active.body.collector ?? null) === canonical(proposed.body.collector ?? null) &&
    canonical(active.body.publisherPolicy) === canonical(proposed.body.publisherPolicy) &&
    active.r.serviceOrigin === r.serviceOrigin && canonical(active.r.scope) === canonical(r.scope) &&
    active.r.configurationSha256 === r.configurationSha256 &&
    canonical(active.r.registrationOriginal) === canonical(r.registrationOriginal) &&
    canonical(active.r.custody) === canonical(r.custody), "install_role_changed", 409);
}

/** Which of the four files `verifyAttendedRole` would refuse, for a copy of the
 * site. Without a whole request nothing can be said about the others. */
export function refusedApproval(gate: AttendedGate, installationId: string,
  files: Record<"request" | "credential" | "proof" | "record", Buffer>): (keyof typeof files)[] {
  const refuses = (check: () => unknown) => { try { check(); return false; } catch { return true; } };
  const json = <T>(name: keyof typeof files) => JSON.parse(files[name].toString("utf8")) as T;
  let proposed: Import;
  try { proposed = inspect(json<Request>("request"), gate, installationId); } catch { return ["request"]; }
  const credential = refuses(() => requireCredential(proposed, files.credential));
  return [...credential ? ["credential" as const] : [],
    // The proof is made with the credential.
    ...!credential && refuses(() => requireProof(proposed, files.credential, json<Proof>("proof"))) ? ["proof" as const] : [],
    ...refuses(() => requireRecord(proposed, json("record"), gate, installationId)) ? ["record" as const] : []];
}

// Only the lease holder may promote a staged packet after checking the
// consumed chain original, host policy and the Wizard selection.
export async function acceptImport(proposal: Import, lease: Pick<OperationLease, "assertHeld">,
  verify: (approval: Hex) => Promise<string>) {
  const { request: { receiver, packet, approval }, receipt, r } = proposal;
  const file = receiver.managedInputsFile;
  await lease.assertHeld();
  const mac = await verify(approval);
  insist(/^[a-f0-9]{64}$/.test(mac), "install_role_changed", 409);
  const proof = { receipt, mac };
  await preflightDestination(proofFile(file), recordBytes(proof));
  await preflightDestination(file, recordBytes(packet.record));
  await lease.assertHeld();
  await remember(proofFile(file), proof);
  requireOwnerGrantTime(r.grant);
  await lease.assertHeld();
  await remember(file, packet.record);
  await lease.assertHeld();
}
