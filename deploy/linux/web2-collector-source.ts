/** The installed source for the service's collector session. It supports one
 * state: a first installation on a primary Handshake name with its first
 * practice activation, set up by this same service run. Everything else, and
 * anything missing or unfinished, returns nothing and logs one plain reason.
 * It reads everything twice and never repairs, signs or writes. */
import assert from "node:assert/strict";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Hex } from "viem";
import { canonical, CommunityError, hashJson } from "../../packages/community/common.ts";
import { parsePlan } from "../../packages/community/hosted-enrollment.ts";
import { web2PrivatePracticeActivationBody } from "../../packages/community/web2-private-practice-activation.ts";
import { linuxWeb2DraftFrom, type LinuxWeb2Draft } from "../../packages/community-setup/linux-web2-profile.ts";
import type { CollectorRevisions } from "../../packages/recognition/collector-selection.ts";
import type { ManagedPublishingRegistration } from "../../packages/release/managed-publishing-admission.ts";
import { recordedLifetime } from "./container-lifetime.ts";
import { collectorInputs } from "./full-native-config.ts";
import { canonicalDigest, readPrivateText, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import { appFailureReason } from "./web2-app-watch.ts";
import type { listenCollectorAuthority } from "./web2-collector-authority.ts";
import { CollectorClosed, type CollectorApplication, type CollectorInstallationReading } from "./web2-collector-installation.ts";
import { readWeb2CollectorLoaded } from "./web2-collector-read.ts";
import type { collectorRevocation } from "./web2-collector-revocation.ts";
import type { CollectorSource } from "./web2-foreground-collector.ts";
import {
  applyWeb2PrivatePracticeToGraph, buildWeb2PrivatePracticeFromPolicy, web2PrivatePracticeRevisionBinding,
} from "./web2-private-practice-release.ts";
import { authenticateWeb2CollectorSafeView, type Web2ChainAuthority } from "./web2-profile-authority.ts";
import { collectorForPolicy, requireWeb2CollectorGraph, type Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

export interface CollectorManagedReading {
  managedTrust: TrustAnchor;
  managedProfileHash: string;
  managedProfileGeneration: number;
  registration: SignedRecord<ManagedPublishingRegistration>;
  slots: CollectorRevisions;
}
export interface CollectorConfigurationPin { operationId: Hex; sha256: string }

export interface CollectorEvidencePorts {
  policy: Web2RuntimeBindingPolicy;
  bootstrap: Parameters<typeof requireWeb2CollectorGraph>[3];
  trust: TrustAnchor;
  chain: Web2ChainAuthority;
  /** The installation with its live gate, only while members are let in. */
  installation: { read(): Promise<CollectorInstallationReading>; inspect(signal: AbortSignal): Promise<CollectorApplication> };
  managed(): Promise<CollectorManagedReading>;
  /** The given files, in order, as far as active storage has confirmed them. */
  confirmedPins(expected: CollectorConfigurationPin[]): Promise<string[]>;
}
type Lookup = { source: Omit<CollectorSource, "bind">; target: Parameters<typeof listenCollectorAuthority>[1]; readbackKeyFile: string };

const RETRY_MS = 30_000;

/** A plan that was signed before its registration keeps no receipt. The signed
 * managed registration names the transaction, and the receipt comes from the
 * chain. Both only locate it: the safe view authenticates the whole original. */
async function registeredDraft(chain: Web2ChainAuthority, draft: LinuxWeb2Draft, transactionHash: Hex) {
  if (draft.enrollment.operations.some(op => op.kind === "registration" && op.state === "consumed")) return draft;
  const { blockHash, blockNumber } = await chain.client.getTransactionReceipt({ hash: transactionHash });
  return linuxWeb2DraftFrom({ ...draft, enrollment: { ...draft.enrollment, operations: [
    ...draft.enrollment.operations.filter(op => op.kind !== "registration"),
    { kind: "registration", state: "consumed", transactionHash, receipt: { transactionHash, blockHash, blockNumber: String(blockNumber) } },
  ] } });
}

/** What the host itself started the application with. The launch file supplies
 * the byte order of the texts, after its records were verified here. */
function launchedWith(ports: CollectorEvidencePorts, files: CollectorInstallationReading) {
  const { policy, trust, bootstrap } = ports, { launch } = files;
  const plan = verifyRecord(files.record, trust), release = verifyRecord(launch.release, trust);
  assert(launch.schema === "pirate.linux-web2-launch/1" && !Object.hasOwn(launch, "upgradeDigest") &&
    launch.minimumGeneration === 1 && launch.currentAdmissionFile === policy.currentAdmissionFile &&
    launch.privateRuntimeDirectory === policy.nativeRuntimeDirectory && canonicalDigest(launch.trust) === canonicalDigest(trust) &&
    release.artifactDigest === plan.releaseArtifactDigest && release.sourceDigest === plan.releaseSourceDigest,
    "collector_launch_changed");
  verifyRecord(launch.applicationRelease, trust);
  requireWeb2CollectorGraph(policy, release.graph, plan, bootstrap);
  const practice = verifyRecord(JSON.parse(files.practice.text) as SignedRecord<unknown>, trust);
  const body = web2PrivatePracticeActivationBody(practice, plan, policy.privatePracticeTemplate);
  const produced = buildWeb2PrivatePracticeFromPolicy(plan.draft.deployment, release.graph.durableScope, body.privatePractice);
  const graph = applyWeb2PrivatePracticeToGraph(release.graph, produced).graph;
  const expiry = body.danceOwnerContextExpiresAtSeconds;
  const inputs = collectorInputs(expiry === undefined ? graph : { ...graph, applicationBindings: [...graph.applicationBindings,
    { name: "WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT", text: String(expiry) }] }, "serve", canonicalDigest(body));
  if (!inputs) throw new CollectorClosed("collector_not_selected");
  const { file: _, ...profile } = inputs;
  const original = JSON.stringify({ schema: "pirate.web2-native-application-original/1", record: files.record,
    release: launch.applicationRelease, trust: launch.trust, durableScope: release.graph.durableScope }) + "\n";
  return { plan, practice: body, original, host: { originalGeneration: 1, original, upgrade: null,
    deployment: release.graph.directoryRuntimeBinding, activation: files.activation, ...profile } };
}

/** The directory of the present start. Its name only leads to the socket. The
 * exchange there still has to answer for the boot id of the signed readback. */
async function bootSocket(runtime: string, startedAt: string, original: string) {
  const found: string[] = [];
  for (const name of await readdir(runtime)) {
    if (!/^boot-[a-zA-Z0-9]{6}$/.test(name)) continue;
    try {
      const file = join(runtime, name, "web2-original.json"), socket = join(runtime, name, "serve.sock");
      if ((await lstat(file)).mtimeMs < Date.parse(startedAt) || !(await lstat(socket)).isSocket()) continue;
      if (await readPrivateText(file) === original) found.push(socket);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (found.length !== 1) throw new CollectorClosed(found.length ? "application_start_ambiguous" : "application_start_not_found");
  return found[0]!;
}

export function installedCollectorSource(
  ports: CollectorEvidencePorts,
  revocation: ReturnType<typeof collectorRevocation>,
  again: () => void,
  report = (reason: string) => { process.stderr.write(JSON.stringify({ event: "web2_collector_closed", reason }) + "\n"); },
) {
  const { policy, trust, chain } = ports;
  let reported: string | undefined, head: { number: bigint; hash: string } | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined, ageing: ReturnType<typeof setTimeout> | undefined;
  /** Nothing else starts a closed collector once setup has ended. */
  function later() {
    clearTimeout(retry);
    retry = setTimeout(again, RETRY_MS);
    retry.unref();
  }
  function close(error: unknown) {
    const reason = error instanceof CollectorClosed ? error.message
      : error instanceof CommunityError ? error.code : appFailureReason(error);
    if (reason !== reported) report(reason);
    reported = reason;
  }

  /** Everything except the container and the loaded texts, read once. */
  async function evidence() {
    const files = await ports.installation.read();
    const launched = launchedWith(ports, files), { plan, practice } = launched;
    const managed = await ports.managed();
    const { registrationOriginal, configurationSha256 } = managed.registration.body;
    const pins = await ports.confirmedPins([
      { operationId: parsePlan(registrationOriginal.plan).commitment, sha256: configurationSha256 },
      { operationId: hashJson({ schema: "pirate.web2-activation-rev2-pin/1",
        communityId: plan.draft.enrollment.communityId, sha256: practice.configurationSha256 }), sha256: practice.configurationSha256 },
    ]);
    if (pins.length !== 2) throw new CollectorClosed("storage_configuration_unconfirmed");
    const view = await authenticateWeb2CollectorSafeView({ ...chain, initialSetup: false, registrationMayMove: false,
      privatePracticeRevision: web2PrivatePracticeRevisionBinding(practice.privatePractice),
      activationTransaction: practice.activationTransactionHash,
    }, await registeredDraft(chain, plan.draft, registrationOriginal.transactionHash));
    const safe = { number: BigInt(view.safe.safeBlock), hash: view.safe.safeBlockHash };
    if (head && (safe.number < head.number || (safe.number === head.number && safe.hash !== head.hash)))
      throw new CollectorClosed("chain_head_went_back");
    head = safe;
    return { files, launched, managed, pins, view };
  }
  type Evidence = Awaited<ReturnType<typeof evidence>>;
  const fixed = ({ files, managed, pins, view }: Evidence) =>
    canonicalDigest([files, managed, pins, view.configuration, view.transaction]);

  async function lookup(signal: AbortSignal): Promise<Lookup | undefined> {
    // Before the first read, so that a change during the reads ends this too.
    const lost = revocation.current();
    const end = (reason: string) => { if (!lost.aborted && revocation.current() === lost) revocation.revoke(reason); };
    function current() {
      signal.throwIfAborted();
      if (lost.aborted) throw new CollectorClosed("changed_while_reading");
    }
    /** The chain view may be used no longer than its own age allows. */
    function age({ view }: Evidence) {
      clearTimeout(ageing);
      const left = Number(view.validThrough) * 1000 - Date.now();
      if (left <= 0) throw new CollectorClosed("chain_view_expired");
      ageing = setTimeout(end, left, "chain_view_expired");
      ageing.unref();
    }
    try {
      const choice = collectorForPolicy(policy);
      if (!choice?.expectedLearningRecords) throw new CollectorClosed("installation_not_supported");
      const first = await evidence();
      current();
      const { plan, original, host } = first.launched;
      const target = { policy, plan: { installationId: plan.installationId, generation: plan.generation, targetDigest: plan.targetDigest },
        ca: await readFile(policy.ingress.upstreamCaFile), readbackKey: await readPrivateText(policy.graph.readbackKeyFile) };
      const application = await ports.installation.inspect(signal), { running } = application;
      const [app] = running;
      if (running.length !== 1 || !app) throw new CollectorClosed("application_not_running");
      const socketPath = await bootSocket(policy.nativeRuntimeDirectory, app.startedAt, original);
      // The boot id names this lifetime and proves nothing. It counts only with
      // a digest of the host's own texts, twice the same, from this container.
      const loaded = await readWeb2CollectorLoaded({ ...target, host }, signal);
      current();
      const second = await evidence();
      const same = await ports.installation.inspect(signal);
      const repeated = await readWeb2CollectorLoaded({ ...target, host }, signal);
      current();
      if (fixed(first) !== fixed(second) || recordedLifetime(running, same.running) !== "same" || !application.alive() ||
          canonical(loaded) !== canonical(repeated) || await bootSocket(policy.nativeRuntimeDirectory, app.startedAt, original) !== socketPath)
        throw new CollectorClosed("changed_while_reading");
      age(second);
      const settled = fixed(second), { bootId, digest } = loaded, { managed } = second;
      lost.addEventListener("abort", () => { clearTimeout(ageing); later(); }, { once: true });
      current();
      reported = undefined;
      return {
        target: policy.target, readbackKeyFile: policy.graph.readbackKeyFile,
        source: {
          socketPath, bootId, original, expectedLoaded: JSON.stringify({ bootId, digest }), policy: choice, running, trust,
          managedTrust: managed.managedTrust, managedProfileHash: managed.managedProfileHash,
          managedProfileGeneration: managed.managedProfileGeneration,
          observe: (expected, stop) => readWeb2CollectorLoaded({ ...target, bootId, expectedLoaded: expected }, stop),
          async read(stop) {
            try {
              lost.throwIfAborted();
              const now = await evidence();
              stop.throwIfAborted();
              if (!application.alive()) throw new CollectorClosed("application_ended");
              if (fixed(now) !== settled) throw new CollectorClosed("installation_changed");
              age(now);
              const { files, managed: { registration, slots }, pins, view } = now;
              return { lost, bootId, running, primary: true, retired: true, holds: [], storagePins: pins,
                admission: files.admission, activation: files.activation, applied: files.applied,
                practice: { record: JSON.parse(files.practice.text), applied: files.practice.applied },
                registration, slots, configuration: view.configuration, transaction: view.transaction, safe: view.safe };
            } catch (error) {
              // Ending the session drains it. A refusal alone could leave the
              // exchange broken, and then nothing may replace it.
              if (!lost.aborted) {
                close(error);
                end("collector_evidence_refused");
              }
              throw error;
            }
          },
        },
      };
    } catch (error) {
      clearTimeout(ageing);
      if (signal.aborted) return;
      close(error);
      later();
      return;
    }
  }
  return { lookup, stop() { clearTimeout(retry); clearTimeout(ageing); } };
}
