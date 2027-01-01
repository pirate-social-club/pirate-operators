#!/usr/bin/env node
/** Service-account half of web2-host-setup-cli.py. Each action reads one
 * private request file, so no value reaches the command line, and prints one
 * line of public JSON. Errors are fixed codes without paths or contents. */
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { authorFileList, authorUnits, authorUid, playbackUnits } from "./private-live-service.ts";
import { checkPrimaryIngress } from "./shared-ingress.ts";
import { requireRegistrarPins } from "./primary-admission.ts";
import assert from "node:assert/strict";
import { constants, readFileSync } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createPublicClient, http, type Address } from "viem";
import { hash, privateDirectory, syncDirectory, writePrivateFileOnce } from "./backend-state.ts";
import { evaluateProvisioningLifetimes } from "./web2-lifetime-preflight.ts";
import { canonicalDigest, canonicalPublicKeyIdentity, readPrivateJSON, readPrivateText } from "./installed-records.ts";
import type { Web2HostProvisionConfig } from "./web2-host-provision.ts";
import type { Web2BootstrapRelease } from "./installed-release.ts";
import { composeHost, composeLayout, drawingRelease, measuredHostFingerprint, type Funding, type HostFacts, type HostIssuer } from "./web2-host-compose.ts";
import {
  createDrawingSender, createHostIdentities, createRedirectLeaf, createServiceCredential, hostRedirect, redirectRecords, type HostIdentities,
} from "./web2-host-keys.ts";
import { hostEnsMirror, type HostEnsMirror } from "./web2-host-ens-mirror.ts";
import { prepareNextMember, setupMember } from "./web2-host-member.ts";
import { validateHostEnsConfig } from "./web2-host-ens-name.ts";
import { checkHostEnsInputs, prepareHostEns, readSetupMember, type HostEnsRequest } from "./web2-host-ens-setup.ts";
import { checkReturnedVerification, permitHostReturn, placeHostReturn, type PlaceReturn } from "./web2-host-return.ts";
import { sharedSettings } from "./web2-host-compose-shared.ts";
import { hostRecognitionCheck, type RecognitionRequest } from "./web2-host-recognition.ts";

const LIMIT = 16 * 1024 ** 2;
const SAFE = /^[a-z][a-z0-9_]{2,96}$/;

const encode = (value: unknown) => JSON.stringify(value, null, 1) + "\n";

async function write(path: string, value: unknown) {
  const bytes = encode(value);
  const file = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
  return hash(bytes);
}

export interface ComposeRequest {
  facts: HostFacts; services: string; servicesSha256: string; identities: string; issuer: HostIssuer;
  bootstrap: string; output: string;
  /** Set once the host is provisioned. Only the approved files count then. */
  approved?: true;
  /** Reproduce unsigned shared plans from the authenticated settings on retry. */
  shared?: true;
  /** A private Live retry must reuse the original set, even before signing. */
  playbackSetup?: "first" | "resume";
  selectedIdentities?: HostIdentities;
}

interface ComposeReview {
  installationId: string; origin: string; communityId: string; sourceHead: string; issuedAt: string; ensMirror?: HostEnsMirror;
}

/** Review can take hours, so the archive is checked again until the policy is
 * signed. From then on a fault in it costs only the mirror, never this program.
 * A provisioned host has a signed policy, so only its approved files count. */
async function recheckMirror({ facts, issuer, approved }: ComposeRequest, review: ComposeReview) {
  if (approved || !review.ensMirror) return;
  try {
    await lstat(join(facts.paths.signed, "binding-policy.json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await hostEnsMirror({ ...review.ensMirror, ...review, trust: issuer.trust });
  }
}

async function selectedIdentities(request: ComposeRequest) {
  const identities = await readPrivateJSON<HostIdentities>(request.identities);
  if (request.playbackSetup || request.shared) assert(isDeepStrictEqual(identities, request.selectedIdentities),
    request.shared ? "shared_identities_changed" : "private_live_identities_changed");
  return identities;
}

// Validate the whole selection without publishing a plan, stage or receipt.
// Recheck the same pins when composing, using the objects just read.
async function composeInputs(request: ComposeRequest, now: number) {
  const text = await readPrivateText(request.services, LIMIT);
  assert(hash(text) === request.servicesSha256, "host_setup_services_changed");
  const identities = await selectedIdentities(request);
  const bootstrap = await readPrivateJSON<Web2BootstrapRelease>(request.bootstrap, LIMIT);
  const files = await composeHost({ facts: request.facts, services: JSON.parse(text), identities, issuer: request.issuer,
    bootstrap, now, firstSetup: request.playbackSetup === "first" });
  const { returning, paths } = request.facts;
  if (returning) await checkReturnedVerification(paths.state, paths.issuer, files.provision.bindingPolicyBody);
  return { files, identities, bootstrap };
}

/** What the author's own copy holds, with the digests of the reviewed release. */
async function selectedAuthorFiles(tools: string, bootstrap: Web2BootstrapRelease) {
  const missing = "private_live_writer_inventory_missing";
  const text = await readFile(join(tools, authorFileList), "utf8").catch(() => assert.fail(missing));
  assert(hash(text) === bootstrap.files[authorFileList], missing);
  const names = JSON.parse(text) as string[];
  for (const name of ["toolchain/node", "source/deploy/bee-writer/private-live-author.ts"]) assert(names.includes(name), missing);
  return Object.fromEntries(names.map(name => {
    const pin = bootstrap.files[name];
    assert(pin && /^[0-9a-f]{64}$/.test(pin) && name.split("/").every(part => part && part !== "." && part !== ".."), missing);
    return [name, pin];
  }));
}

/** A finished set is checked and reused, so its approval window cannot move. */
async function compose(request: ComposeRequest) {
  const { facts, output } = request;
  if (facts.memberSha256 !== undefined) {
    await readSetupMember(join(facts.paths.keys, "ens"), facts.paths.state, facts.serverIpv4,
      request.issuer.trust, facts.memberSha256);
  }
  await privateDirectory(dirname(output));
  const receipt = join(output, "receipt.json");
  let interrupted: { files: Record<string, string>; review: ComposeReview } | undefined;
  try {
    const saved = await readPrivateJSON<{ files: Record<string, string>; review: ComposeReview }>(receipt);
    for (const [name, sha256] of Object.entries(saved.files))
      assert(hash(await readPrivateText(join(output, name), LIMIT)) === sha256, "host_setup_composed_files_changed");
    if (request.playbackSetup === "resume") {
      const { bindingPolicyBody: policy } = await readPrivateJSON<{ bindingPolicyBody: Web2RuntimeBindingPolicy }>(
        join(output, "provision.json"), LIMIT);
      assert(policy?.ingress?.tls?.kind === "hns-primary" &&
        policy.ingress.tls.placement?.hostFingerprint === await measuredHostFingerprint(facts),
        "private_live_preparation_changed");
      await checkPrimaryIngress(policy.ingress);
      const playback = await readPrivateJSON<{ identities: HostIdentities }>(join(output, "private-live.json"), LIMIT);
      assert(isDeepStrictEqual(playback.identities, await selectedIdentities(request)), "private_live_identities_changed");
    }
    await recheckMirror(request, saved.review);
    if (request.playbackSetup === "resume" || (!request.playbackSetup && !request.shared)) return saved;
    // The receipt reached disk before setup could pin it. Reproduce every
    // derived digest from the original inputs and issuance time before reuse.
    interrupted = saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  assert(request.playbackSetup !== "resume", "private_live_preparation_changed");
  assert(!request.approved, "host_setup_approved_files_missing");
  const { files, identities, bootstrap } = await composeInputs(request,
    interrupted ? Date.parse(interrupted.review.issuedAt) : Date.now());
  const plan = files.provision.bindingPolicyBody.graph.probePlanFile;
  await writePrivateFileOnce(plan, Buffer.from(encode([]))).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
    const existing = await readPrivateJSON<unknown>(plan).catch(() => null);
    assert(Array.isArray(existing) && existing.length === 0,
      request.playbackSetup ? "private_live_probe_plan_invalid" : "host_setup_probe_plan_invalid");
  });
  // Contains only derived public files. An interrupted copy is safe to discard.
  const stage = output + ".new";
  if (!interrupted) {
    await rm(stage, { recursive: true, force: true });
    await mkdir(stage, { mode: 0o700 });
  }
  const stageFile = (name: string, value: unknown) => interrupted ? hash(encode(value)) : write(join(stage, name), value);
  const digests: Record<string, string> = {};
  const writerFiles = facts.playback && Object.fromEntries(["bee-proxy.mjs", "viewer-pieces.mjs", "install-writer.py",
    "one_server.py", "writer_binding.py"].map(name => {
    const pin = bootstrap.files["source/deploy/bee-writer/" + name];
    assert(pin && /^[0-9a-f]{64}$/.test(pin), "private_live_writer_inventory_missing");
    return [name, pin];
  }));
  for (const [name, value] of Object.entries({
    ...(facts.playback && { "private-live.json": { policy: files.provision.bindingPolicyBody, identities,
      trust: request.issuer.trust, writerFiles } }),
    "provision.json": files.provision, "temporary-agent.json": files.temporaryAgent, "agent.json": files.agent,
    "funding.json": files.funding, "lifetimes.json": files.lifetimes, "preflight.json": files.preflight, "application-profile.json": files.applicationProfile,
  })) digests[name] = await stageFile(name, value);
  const policy = files.provision.bindingPolicyBody;
  if (facts.playback) {
    const authorFiles = await selectedAuthorFiles(facts.paths.tools, bootstrap);
    digests["private-author.json"] = await stageFile("private-author.json", {
      schema: "pirate.private-live-author/1", role: "author", uid: authorUid, installationId: facts.installationId,
      policy, identities, trust: request.issuer.trust, writerFiles, bootstrap, files: authorFiles, site: facts.playback,
    });
    digests["private-author-units.json"] = await stageFile("private-author-units.json",
      authorUnits(policy as Web2RuntimeBindingPolicy, digests["private-author.json"]));
    digests["private-live-units.json"] = await stageFile("private-live-units.json",
      playbackUnits(policy as Web2RuntimeBindingPolicy, digests["private-live.json"]!));
  }
  const saved = { files: digests, review: {
    installationId: facts.installationId, origin: policy.origin, serverIpv4: facts.serverIpv4, features: facts.features,
    communityId: identities.communityId, addresses: identities.addresses,
    ...(facts.drawing ? { drawingWallet: facts.drawing.drawingWallet } : {}),
    ...(files.ensMirror ? { ensMirror: files.ensMirror } : {}),
    ...(facts.reportUrl ? { reportUrl: facts.reportUrl } : {}),
    ...(facts.redirect || facts.primary ? { hnsRecords: redirectRecords((facts.redirect ?? facts.primary)!, facts.serverIpv4) } : {}),
    sourceHead: bootstrap.sourceHead, artifactDigest: bootstrap.artifactDigest, imageId: bootstrap.imageId,
    issuerDigest: request.issuer.issuerDigest, registrar: files.agent.registrationAuthority.registrar,
    funding: files.funding.accounts, signingOrigin: files.provision.signingOrigin, allowedOrigins: policy.graph.allowedOrigins,
    issuedAt: new Date(policy.issuedAt!).toISOString(), expiresAt: new Date(policy.expiresAt!).toISOString(),
    servicesSha256: request.servicesSha256, provisionSha256: digests["provision.json"],
    ...(request.playbackSetup ? { playbackSha256: digests["private-live.json"],
      authorSha256: digests["private-author.json"], authorUnitsSha256: digests["private-author-units.json"],
      playbackUnitsSha256: digests["private-live-units.json"] } : {}),
  } };
  if (interrupted) {
    assert.deepEqual(interrupted, saved, request.shared ? "shared_preparation_changed" : "private_live_preparation_changed");
    return saved;
  }
  await write(join(stage, "receipt.json"), saved);
  await syncDirectory(stage);
  await rename(stage, output);
  await syncDirectory(dirname(output));
  return saved;
}

/** Status recomputes the commitment but tolerates incomplete attempts. Read
 * the exact unsigned records as the service account before host review. */
async function playbackAttempt(path: string) {
  const text = await readPrivateText(path, LIMIT);
  const cfg: Web2HostProvisionConfig = JSON.parse(text);
  const { installationId, issuerDigest, bindingPolicyBody: policy, directories } = cfg;
  const state = directories.provisionStateDirectory, attempts = join(state, "attempts");
  const attemptId = "setup-1", dir = join(attempts, attemptId);
  for (const folder of [state, attempts, dir]) await privateDirectory(folder);
  assert.deepEqual(await readdir(attempts), [attemptId]);
  const read = (name: string) => readPrivateJSON<Record<string, unknown>>(join(dir, name + ".json"), LIMIT);
  const record = await readPrivateJSON<Record<string, unknown>>(join(state, "commitment.json"));
  const { commitmentDigest, dockerSocketGid, recordedAt } = record;
  assert(typeof commitmentDigest === "string" && /^[a-f0-9]{64}$/.test(commitmentDigest));
  assert(Number.isSafeInteger(dockerSocketGid) && Number.isSafeInteger(recordedAt));
  const id = { installationId, issuerDigest, commitmentDigest };
  assert.deepEqual(record, { schema: "pirate.web2-host-provision-commitment-record/1", ...id,
    policyIssuedAt: policy.issuedAt, policyExpiresAt: policy.expiresAt, recordedAt, dockerSocketGid,
    unitRuntimeDirectory: directories.nativeRuntimeDirectory });
  const meta = await read("attempt");
  assert(Number.isSafeInteger(meta.createdAt));
  assert.deepEqual(meta, { schema: "pirate.web2-provision-attempt/1", ...id, attemptId,
    priorCommitment: null, createdAt: meta.createdAt });
  const starts = [];
  assert.equal((await readdir(dir)).length, 5);
  for (const [kind, body] of Object.entries({ bootstrap: cfg.bootstrapBody, "binding-policy": policy })) {
    const pair: Record<string, string> = { attemptId, kind, issuerDigest, commitmentDigest, candidateDigest: canonicalDigest(body) };
    assert.deepEqual(await read("request-" + kind), { schema: "pirate.web2-provision-signing-request/1", ...pair, body });
    const start = await read("start-" + kind);
    assert(Number.isSafeInteger(start.at));
    assert.deepEqual(start, { schema: "pirate.web2-provision-signing-event/1", ...pair, phase: "start", at: start.at });
    starts.push(start);
  }
  return { ...id, dockerSocketGid, starts, provisionSha256: hash(text) };
}

/** Reads balances. Nothing in setup can send a transaction. */
async function fundingStatus({ rpcUrl, accounts }: Funding) {
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 20_000, retryCount: 2 }) });
  try {
    assert(await client.getChainId() === 6343);
    return await Promise.all(accounts.map(async row => {
      const balance = await client.getBalance({ address: row.address as Address });
      return { ...row, chainId: 6343, balanceWei: String(balance), funded: balance >= BigInt(row.minimumWei) };
    }));
  } catch {
    throw new Error("host_setup_funding_unreadable"); // An RPC error can quote its address.
  }
}

export async function runHostCompose(action: string, requestFile: string): Promise<unknown> {
  assert(requestFile.startsWith("/"), "host_setup_arguments_invalid");
  if (action === "shared-settings") {
    assert(requestFile === "/dev/stdin", "host_setup_arguments_invalid");
    return sharedSettings(JSON.parse(readFileSync(0, "utf8")));
  }
  if (action === "primary-trust") {
    requireRegistrarPins();
    return { state: "challenge-only" };
  }
  if (action === "identities") {
    const { drawing, redirect, ...request } = await readPrivateJSON<Parameters<typeof createHostIdentities>[0] &
      { drawing?: { directory: string; stateRoots: string[] };
        redirect?: { directory: string; hnsHostname: string; serverIpv4: string } }>(requestFile);
    if (drawing) await drawingRelease(); // Before any key exists.
    const identities = await createHostIdentities(request);
    const tls = redirect && await createRedirectLeaf(redirect.directory, redirect.hnsHostname);
    return { identities, ...(drawing ? { drawing: await createDrawingSender(drawing.directory, drawing.stateRoots) } : {}),
      ...(redirect && tls ? { redirect: { tls, records: redirectRecords(tls, redirect.serverIpv4) } } : {}) };
  }
  if (action === "playback-attempt") return playbackAttempt(requestFile);
  if (action === "validate-playback") {
    const request = await readPrivateJSON<ComposeRequest>(requestFile, LIMIT);
    assert(request.playbackSetup === "first" && !request.approved, "private_live_preparation_changed");
    const { identities, files } = await composeInputs(request, Date.now());
    // A bad services document must remain correctable. The full preflight
    // still rechecks the installation and remaining lifetimes after recognition.
    try { canonicalPublicKeyIdentity(files.provision.managedInputsTrust); }
    catch { throw Error("host_setup_trust_invalid"); }
    const { windows, maxSafeBlockAge } = await evaluateProvisioningLifetimes(files.lifetimes);
    assert(maxSafeBlockAge.status === "PASS", "host_setup_block_age_mismatch");
    assert(windows.some(row => row.name === "owner_publishing_grant" && row.status === "PASS") &&
      !windows.some(row => row.name === "dance_owner_window" && row.status !== "PASS"), "host_setup_publishing_window_invalid");
    return { identities, servicesSha256: request.servicesSha256 };
  }
  if (action === "compose") return compose(await readPrivateJSON<ComposeRequest>(requestFile, LIMIT));
  if (action === "ens" || action === "validate-member" || action === "member-proposal" || action === "issue-member") {
    // An upgrade names the community itself. It reads the installed plan.
    const { identities, selection, next, ...request } = await readPrivateJSON<HostEnsRequest & { identities?: string;
      next?: Parameters<typeof prepareNextMember>[1];
      selection?: { identities: HostIdentities; state: string; serverIpv4: string; issuer: HostIssuer; digest?: string };
    }>(requestFile);
    if (selection) {
      assert(identities && request.hostnameMode === "hns-primary", "host_setup_ens_member_required");
      const saved = await readPrivateJSON<HostIdentities>(identities);
      assert(isDeepStrictEqual(saved, selection.identities), "host_setup_identities_changed");
      if (action === "member-proposal" || action === "issue-member")
        return setupMember(action, { ...request, communityId: saved.communityId }, selection);
      const { signed, digest } = await readSetupMember(request.directory, selection.state, selection.serverIpv4,
        selection.issuer.trust, selection.digest);
      const named = { ...request, communityId: saved.communityId, member: signed };
      if (action === "validate-member") {
        await checkHostEnsInputs(named);
        validateHostEnsConfig(named);
        return { digest };
      }
      assert(selection.digest === digest, "host_setup_ens_member_changed");
      return prepareHostEns(named);
    }
    assert(action === "ens" && !(identities && request.hostnameMode), "host_setup_ens_member_required");
    const named = identities === undefined ? request
      : { ...request, communityId: (await readPrivateJSON<HostIdentities>(identities)).communityId };
    return next ? prepareNextMember(named, next) : prepareHostEns(named);
  }
  if (action === "recognition") return hostRecognitionCheck(await readPrivateJSON<RecognitionRequest>(requestFile));
  if (action === "funding") return fundingStatus(await readPrivateJSON<Funding>(requestFile));
  if (action === "layout") {
    const { facts, bootstrap, output } = await readPrivateJSON<{ facts: HostFacts; bootstrap: string; output: string }>(requestFile, LIMIT);
    await privateDirectory(dirname(output));
    return { sha256: await write(output, await composeLayout(facts, await readPrivateJSON(bootstrap, LIMIT))) };
  }
  if (action === "redirect") {
    const { redirects, hnsHostname, serverIpv4 } = await readPrivateJSON<{ redirects: string; hnsHostname: string; serverIpv4: string }>(requestFile);
    const tls = await hostRedirect(redirects, hnsHostname);
    return { tls, records: redirectRecords(tls, serverIpv4) };
  }
  if (action === "return-place") return placeHostReturn(await readPrivateJSON<PlaceReturn>(requestFile));
  if (action === "return-permit") return permitHostReturn(await readPrivateJSON<Parameters<typeof permitHostReturn>[0]>(requestFile));
  assert(action === "credential", "host_setup_arguments_invalid");
  return createServiceCredential((await readPrivateJSON<{ file: string }>(requestFile)).file);
}

export function hostComposeError(error: unknown) {
  if (error instanceof Error && SAFE.test(error.message)) return error.message;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^E[A-Z0-9_]{2,40}$/.test(code) ? "host_setup_fs_" + code.toLowerCase() : "host_setup_compose_failed";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  try {
    const [actionFlag, action, requestFlag, request, ...rest] = process.argv.slice(2);
    assert(actionFlag === "--action" && action && requestFlag === "--request" && request && rest.length === 0,
      "host_setup_arguments_invalid");
    process.stdout.write(JSON.stringify(await runHostCompose(action, request)) + "\n");
  } catch (error) {
    process.stderr.write(JSON.stringify({ error: hostComposeError(error) }) + "\n");
    process.exitCode = 1;
  }
}
