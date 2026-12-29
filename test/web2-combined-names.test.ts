// The combined choice can be refused, silently lose a feature, or fall back to
// ordinary TLS. A locally matching leaf or a signed page must never admit a site.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { hash } from "../deploy/linux/backend-state.ts";
import { copiedEnsAdmission } from "../deploy/linux/community-return-names.ts";
import { checkPrimaryIngress } from "../deploy/linux/shared-ingress.ts";
import { composeHostIngress } from "../deploy/linux/web2-host-compose.ts";
import { hostEnsMirror } from "../deploy/linux/web2-host-ens-mirror.ts";
import { hostEnsName } from "../deploy/linux/web2-host-ens-name.ts";
import { prepareHostEns } from "../deploy/linux/web2-host-ens-setup.ts";
import { createRedirectLeaf, redirectRecords } from "../deploy/linux/web2-host-keys.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { ensHost, sourceHead } from "./fixtures/web2-host-ens.ts";
import { a, h, hostServicesFixture } from "./fixtures/web2-host-setup.ts";

const run = promisify(execFile);
const program = join(import.meta.dirname, "../deploy/linux/web2-host-setup-cli.py");
const machine = join(import.meta.dirname, "fixtures/web2-host-setup-host.py");
const hostname = "site.hnstest", origin = "https://site.hnstest", installationId = "site-hnstest";
const communityKey = h("a"), communityId = directoryInstanceId(6343, communityKey);
const page = { ensName: "community-test.eth", ensRpcUrl: "https://ens-rpc.example" };
const serverIpv4 = "192.0.2.10", destination = "198.51.100.20";

async function choices(t: TestContext, address: object) {
  const root = await mkdtemp(join(tmpdir(), "combined-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "choices.json"), settings = join(root, "settings.json");
  const services = join(root, "services.json"), features = ["live"];
  // The absence of remote writer URLs selects the writer beside the site.
  const published = await hostServicesFixture(communityId, features);
  const text = JSON.stringify({ ...published, live: { hostWallet: published.live!.hostWallet,
    gnosisRpcUrls: ["https://rpc-a.example", "https://rpc-b.example"] } });
  await writeFile(services, text, { mode: 0o600 });
  await writeFile(settings, JSON.stringify({ root, runtime: join(root, "run") }));
  await writeFile(file, JSON.stringify({
    schema: "pirate.web2-host-setup/1", communityKey, serverIpv4, features, ...address, ...page,
    shipment: { directory: join(root, "shipment"), sha256: "1".repeat(64) },
    services: { file: services, sha256: hash(text) },
  }));
  return { root, file, settings };
}

// Read the shipped selections before any machine step. Only the command below
// decides whether setup may proceed with them.
async function selection(file: string) {
  const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("setup", sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
try:
    c = m.load_choices(sys.argv[2])
    setup = m.Setup(m.Host(), c)
    print(json.dumps(dict(hostname=c["hostname"], mode=c.get("hostnameMode"), redirect=c.get("hnsHostname"),
                          communityKey=c["communityKey"], features=c["features"], page=setup.ens_choice(),
                          writerHere=setup.writer_here(setup.services()))))
except m.Stop as stop:
    print(json.dumps(stop.report))`, program, file]);
  return JSON.parse(stdout);
}

const together = { communityKey, features: ["live"], page, writerHere: true };

test("one community selects a Handshake primary, its .eth page and Live before independent trust is required", async t => {
  const { root, settings, file } = await choices(t, { hostname, hostnameMode: "hns-primary" });
  // No independent evidence or shipment is supplied. Reaching a host step,
  // accepting a redirect or returning success would all be unsafe.
  const before = (await readdir(root)).sort();
  const loaded = await selection(file);
  const attempt = () => run("/usr/bin/python3", ["-I", "-B", machine, settings, program, file, "--without-comments"], { cwd: root }).then(
    () => assert.fail("setup proceeded without independent evidence"),
    (failure: { code: number; stderr: string; stdout: string }) => {
      assert.equal(failure.code, 1);
      assert.equal(failure.stdout, "");
      return JSON.parse(failure.stderr);
    });
  const pinned = await readFile(settings, "utf8");
  await writeFile(settings, JSON.stringify({ ...JSON.parse(pinned), unpinned: true }));
  const command = await attempt();
  await writeFile(settings, pinned);
  assert.deepEqual((await readdir(root)).sort(), before);
  assert.deepEqual({ command, loaded }, {
    command: { error: "hns_primary_trust_unavailable" },
    loaded: { ...together, hostname, mode: "hns-primary", redirect: null, page: { ...page, hostnameMode: "hns-primary" } },
  });
  // The pinned release goes on and stops only at the shipment that is not there.
  assert.deepEqual(await attempt(), { error: "shipment_file_missing", file: "shipment.json" });
});

test("ordinary setup keeps the .eth page and local Live writer without selecting Handshake", async t => {
  const { file } = await choices(t, { hostname: "community.example" });
  assert.deepEqual(await selection(file), { ...together, hostname: "community.example", mode: null, redirect: null });
});

test("redirect setup keeps the ordinary origin, .eth page and local Live writer", async t => {
  const { file } = await choices(t, { hostname: "community.example", hnsHostname: hostname });
  assert.deepEqual(await selection(file), { ...together, hostname: "community.example", mode: null, redirect: hostname });
});

test("a signed page and a matching primary leaf do not authorize startup or a change of address", async t => {
  // Independent file checks only. No installed policy, publication or copy is invented.
  const f = await ensHost(t);
  const request = { ...f.request, ...page, hostname, installationId, communityId };
  const made = await prepareHostEns(request, input => hostEnsName(input, async () => ({ kind: "none" })));
  assert(made.state === "ready");
  const admissionSha256 = hash(await readFile(made.admissionFile));
  const reviewed = await hostEnsMirror({ trust: f.trust, installationId, origin, communityId, sourceHead,
    admissionFile: made.admissionFile, admissionSha256, mirrors: [f.rootCid] });
  assert.equal(reviewed?.ens, page.ensName);
  assert.equal(reviewed?.rootCid, f.rootCid);
  const recovered = await copiedEnsAdmission(f.at(""), { trust: f.trust,
    policy: { installationId, origin, ensMirrorAdmissionSha256: admissionSha256 } });
  assert.equal(recovered?.ensConfig?.ens, page.ensName);

  const directory = f.at("keys/redirects/" + hostname);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const primary = await createRedirectLeaf(directory, hostname);
  const caddy = f.at("caddy"), state = f.at("state");
  await mkdir(f.at("state/inputs"), { mode: 0o700 });
  await writeFile(caddy, "fixture");
  await writeFile(f.at("state/inputs/upstream-ca.crt"), "fixture CA");
  const identities = { hostname, upstreamCaSha256: hash("fixture CA") };
  for (const address of [serverIpv4, destination]) {
    const facts = { schema: "pirate.web2-host-facts/1" as const, hostname, serverIpv4: address,
      paths: { state, caddy }, ports: { upstream: 29443 }, primary };
    // Supplying writer facts by hand is no substitute for admitted composition.
    await assert.rejects(composeHostIngress({ ...facts, features: ["live"], writer: {
      writerHost: "writer.example", gatewayHost: "gateway.example", siteNetwork: "172.18.0.0/16", paidOwner: a("7"),
    } }, identities), /hns_primary_selection_invalid/);
    const ingress = await composeHostIngress({ ...facts, features: [] }, identities);
    assert.equal(ingress.origin, origin);
    assert.deepEqual(ingress.tls, { kind: "hns-primary", entrance: primary });
    assert.deepEqual(redirectRecords(primary, address), [
      hostname + ". A " + address, "_443._tcp." + hostname + ". TLSA 3 1 1 " + primary.allowedSpkiSha256[0],
    ]);
    await assert.rejects(checkPrimaryIngress(ingress), /hns_primary_trust_unavailable/);
  }
});
