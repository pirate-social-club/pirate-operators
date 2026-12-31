// The server of one first installation on a primary Handshake name: private
// folders, TLS readback through the shipped gateway, and the signed policy.
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";
import type { NativeGraph } from "../../deploy/linux/full-native-config.ts";
import type { SignedRecord, TrustAnchor } from "../../deploy/linux/installed-records.ts";
import type { FullRelease } from "../../deploy/linux/installed-release.ts";
import { publicIngressFrom } from "../../deploy/linux/public-ingress.ts";
import type { Web2PrivatePracticePolicySelection } from "../../deploy/linux/web2-private-practice-release.ts";
import { applyWeb2PolicyFeatures, web2TargetDigest, type Web2RuntimeBindingPolicy } from "../../deploy/linux/web2-runtime-binding.ts";
import { canonical } from "../../packages/community/common.ts";
import type { LinuxWeb2Draft } from "../../packages/community-setup/linux-web2-profile.ts";
import { collectorLoaded, type LinuxCommunityEnv } from "../../services/linux-community.ts";
import { registrationIngress } from "./origin-signer.ts";
import { sharedLeaf } from "./shared-ingress.ts";

const gateway = (await import(new URL("../../deploy/linux/full-gateway.worker.mjs", import.meta.url).href)).default;
type Host = { trust: TrustAnchor; sign<T>(body: T): SignedRecord<T> };

/** The application's own TLS readback, through the shipped gateway. */
export async function collectorReadback({ origin, readbackKey, cert, key, port = 0, answering }: {
  origin: string; readbackKey: string; cert: Buffer; key: Buffer; port?: number;
  answering(): { env: LinuxCommunityEnv; bootId: string };
}) {
  const readbacks: string[] = [];
  const server = createServer({ cert, key }, (req, res) => {
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
    readbacks.push(req.url!);
    void (async () => {
      const reply: Response = await gateway.fetch(new Request(origin + req.url, { headers }), { READBACK_KEY: readbackKey,
        STARTUP: { fetch: async (url: string) => url.endsWith("/loaded")
          ? collectorLoaded.fetch(new Request(url), answering().env)
          : Response.json({ initialized: true, bootId: answering().bootId }) } });
      const body = Buffer.from(await reply.arrayBuffer());
      res.writeHead(reply.status, Object.fromEntries(reply.headers)).end(body);
    })().catch(() => res.destroy());
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  // A fixture that fails later must still let its test process end.
  server.unref();
  return { readbacks, port: (server.address() as { port: number }).port,
    close() { server.close(); server.closeAllConnections(); },
    async closed() {
      const done = once(server, "close");
      server.close();
      server.closeAllConnections();
      await done;
    } };
}

export async function collectorPlace(root: string, { origin, installationId, durableScope, answering }: {
  origin: string; installationId: string; durableScope: string;
  answering(): { env: LinuxCommunityEnv; bootId: string };
}) {
  const at = (...path: string[]) => join(root, ...path), hostname = new URL(origin).hostname;
  for (const path of ["control", "inputs", "plans", "plans/wizard", "admission", "maintenance", "run"])
    await mkdir(at(path), { mode: 0o700 });
  const save = (path: string, value: unknown) => writeFile(at(path),
    typeof value === "string" ? value : canonical(value) + "\n", { mode: 0o600 });
  const readbackKey = randomBytes(32).toString("hex"), hostFingerprint = "1".repeat(64);
  await save("inputs/readback.key", readbackKey);

  const leaf = await sharedLeaf(root, "DNS:" + hostname, hostname), ca = await readFile(leaf.tlsCertFile);
  // The entrance keeps its folder to itself, so the readback's own copy is apart.
  await save("plans/upstream.pem", ca.toString());
  const { readbacks, port, close, closed } = await collectorReadback({ origin, readbackKey, cert: ca, key: await readFile(leaf.tlsKeyFile), answering });

  const primary = registrationIngress(origin, true);
  const ingress = publicIngressFrom({ ...primary, upstream: "https://127.0.0.1:" + port, upstreamServerName: hostname,
    upstreamCaFile: at("plans/upstream.pem"), upstreamCaSha256: leaf.tlsCertSha256, configurationFile: at("plans/Caddyfile"),
    tls: { kind: "hns-primary", entrance: leaf, placement: { ipv4: "192.0.2.1", ipv6: null, hostFingerprint } } });
  const inputs = at("inputs"), user = process.getuid!() + ":" + process.getgid!();
  const target: Web2RuntimeBindingPolicy["target"] = {
    installationId, daemonId: "fixture", docker: "/fixture/docker", dockerSha256: "b".repeat(64),
    socket: "/fixture/socket", dockerConfig: "/fixture/client", stateRoot: root, maintenanceDirectory: at("maintenance"),
    resourceDirectory: "/fixture/resources", outputDirectory: "/fixture/output", cwd: "/fixture", environment: {},
    hostWriters: [], allowedReadOnlyRoots: [inputs], allowedWritableRoots: [],
    containers: [{ key: "application", name: "fixture", imageId: "fixture", configurationDigest: "c".repeat(64), ingress: true,
      user, argv: [], roles: ["application"], network: "fixture",
      mounts: [{ source: inputs, target: inputs, readOnly: true }],
      ports: [{ ip: "127.0.0.1", host: port, container: 8443 }] }],
  };
  const currentAdmissionFile = at("admission/web2-host-admission.json");
  /** The signed policy and full release, and the launch file made from them. */
  function release(host: Host, draft: LinuxWeb2Draft, input: {
    template: Web2PrivatePracticePolicySelection; artifactDigest: string; sourceDigest: string;
    deployment: string; recognition: string; custody?: Web2RuntimeBindingPolicy["publisherCustody"];
    /** The generation of a finished update, and the digest that its launch file names. */
    generation?: number; upgradeDigest?: string;
  }) {
    const { template, artifactDigest, sourceDigest, generation = 1, upgradeDigest } = input, now = Date.now();
    const graph: Omit<NativeGraph, "directoryRuntimeBinding"> = {
      installationId, durableScope, releaseRoot: "/release", schemaPath: "/release/workerd.capnp",
      stateRoots: { configuration: "/plans", database: "/db", objects: "/objects", jobs: "/jobs",
        scheduler: "/scheduler", readiness: "/ready" }, socket: at("run/control.sock"),
      applicationBindings: [{ name: "RECOGNITION_PROFILE_JSON", text: input.recognition },
        { name: "WEB2_PUBLISHING_ACTIVATION_JSON", file: at("admission/web2-publishing-activation.json") }],
      actors: [], secretBindings: [], requiredRoles: ["application"], queueConfiguration: { scope: durableScope },
      maintenanceConfiguration: { scope: durableScope }, allowedOrigins: [origin],
      listenAddress: "127.0.0.1:" + port, tls: { keyFile: leaf.tlsKeyFile, certificateFile: leaf.tlsCertFile },
      migrationPlanFile: "/release/migration-plan.json", probePlanFile: at("inputs/probe-plan.json"),
      readbackKeyFile: at("inputs/readback.key"),
    };
    const policy = host.sign<Web2RuntimeBindingPolicy>({ schema: "pirate.web2-runtime-binding-policy/1", generation, installationId,
      origin, hostFingerprint, ingress, graph, target, nativeRuntimeDirectory: at("run"), currentAdmissionFile,
      bindingDirectory: at("plans"), bootstrapArtifactDigest: artifactDigest, bootstrapSourceDigest: sourceDigest,
      issuedAt: now - 1000, expiresAt: now + 3600_000, privatePracticeTemplate: template,
      preassignedCommunityKey: draft.configuration.communityKey, ...(input.custody ? { publisherCustody: input.custody } : {}) });
    const full = host.sign({ schema: "pirate.complete-linux-web2-release/1", root: graph.releaseRoot, artifactDigest, sourceDigest,
      graph: applyWeb2PolicyFeatures({ ...graph, directoryRuntimeBinding: input.deployment }, policy.body, draft) } as FullRelease);
    return { policy, release: full, launch: (applicationRelease: unknown) => ({ schema: "pirate.linux-web2-launch/1", trust: host.trust,
      minimumGeneration: generation, release: full, applicationRelease, currentAdmissionFile, privateRuntimeDirectory: at("run"),
      maintenanceDirectory: at("maintenance"), ...(upgradeDigest ? { upgradeDigest } : {}) }) };
  }
  return { at, save, ingress, hostFingerprint, targetDigest: web2TargetDigest(target, ingress, at("run")), readbacks,
    entrance: leaf, currentAdmissionFile, release, close, closed };
}
