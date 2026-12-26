import assert from "node:assert/strict";
import test from "node:test";
import { hash } from "../deploy/linux/backend-state.ts";
import { publicIngressFrom, renderPublicIngress } from "../deploy/linux/public-ingress.ts";

const roles = ["site", "writer", "gateway"] as const;
type Role = typeof roles[number];
const digest = (n: number) => n.toString(16).repeat(64);
function leaf(role: Role, n: number) {
  return {
    hnsHostname: role + ".hns-test", tlsCertFile: "/manual/" + role + "/leaf",
    tlsKeyFile: "/manual/" + role + "/key", tlsCertSha256: digest(n),
    allowedSpkiSha256: [digest(n + 1)],
  };
}
const site = {
  schema: "pirate.linux-public-ingress/1", origin: "https://site.hns-test",
  upstream: "https://127.0.0.1:43443", upstreamServerName: "site.hns-test",
  upstreamCaFile: "/config/root", upstreamCaSha256: digest(0),
  executable: "/tools/caddy", executableSha256: digest(1),
  configurationFile: "/config/Caddyfile", dataDirectory: "/state/caddy",
  httpPort: 80, httpsPort: 443, tls: { kind: "hns-primary", entrance: leaf("site", 2) },
};
const writer = {
  writerHost: "writer.hns-test", gatewayHost: "gateway.hns-test",
  siteNetwork: "172.18.0.0/16", siteIpv4: "192.0.2.8",
};
const report = {
  site: "site.hns-test", swarmNodeUrl: "https://writer.hns-test", swarmGatewayUrl: "https://gateway.hns-test",
};
function evidence(role: Role, n: number) {
  return {
    role, hostname: role + ".hns-test", addresses: ["192.0.2.8"], leafNames: [role + ".hns-test"],
    tlsCertSha256: digest(n), peerCertSha256: digest(n + 2), spkiSha256: digest(n + 1),
  };
}
const proofs = { site: evidence("site", 2), writer: evidence("writer", 5), gateway: evidence("gateway", 8) };
const input = { site, writer, report, writerTls: leaf("writer", 5), gatewayTls: leaf("gateway", 8), proofs };
const prototype = () => import("../deploy/linux/primary-live-names.ts");

test("production still refuses a primary with a local writer or a redirect", () => {
  assert.throws(() => publicIngressFrom({ ...site, writer }), /hns_primary_selection_invalid/);
  assert.throws(() => publicIngressFrom({ ...site, hnsRedirect: input.gatewayTls }), /hns_primary_selection_invalid/);
  assert.throws(() => publicIngressFrom(input));
});

test("only a complete fixed origin and the writer's ordered pair can be planned", async () => {
  const { planPrimaryLive } = await prototype();
  for (const field of Object.keys(input)) {
    const copy = structuredClone(input);
    Reflect.deleteProperty(copy, field);
    assert.throws(() => planPrimaryLive(copy), field);
  }
  for (const change of [
    { origin: report.swarmNodeUrl }, { origin: site.origin + "/" }, { upstreamServerName: writer.writerHost },
    { httpsPort: 8443 }, { upstream: "https://app.example" }, { upstream: "https://127.0.0.1:17633" },
    { writer }, { hnsRedirect: input.gatewayTls }, { tls: { kind: "local-fixture-ca" } },
    { tls: { ...site.tls, entrance: { ...site.tls.entrance, hnsHostname: "" } } },
  ]) assert.throws(() => planPrimaryLive({ ...input, site: { ...site, ...change } }));
  for (const change of [
    { writerHost: "" }, { gatewayHost: "" }, { writerHost: report.site }, { gatewayHost: report.site },
    { gatewayHost: writer.writerHost }, { siteNetwork: "172.18.1.1/16" }, { siteIpv4: "192.0.2.9" },
  ]) assert.throws(() => planPrimaryLive({ ...input, writer: { ...writer, ...change } }));
  for (const change of [
    { site: writer.writerHost }, { swarmNodeUrl: report.swarmGatewayUrl, swarmGatewayUrl: report.swarmNodeUrl },
    { swarmGatewayUrl: report.swarmGatewayUrl + "/" }, { swarmNodeUrl: undefined },
  ]) assert.throws(() => planPrimaryLive({ ...input, report: { ...report, ...change } }));
  for (const name of ["sub.writer.hns-test", "writer.localhost"]) {
    assert.throws(() => planPrimaryLive({
      ...input, writer: { ...writer, writerHost: name }, writerTls: { ...input.writerTls, hnsHostname: name },
      report: { ...report, swarmNodeUrl: "https://" + name },
      proofs: { ...proofs, writer: { ...proofs.writer, hostname: name, leafNames: [name] } },
    }));
  }
});

test("each role needs its own address, exact leaf, files and disjoint pins", async () => {
  const { planPrimaryLive } = await prototype();
  for (const role of roles) {
    const proof = proofs[role];
    for (const field of Object.keys(proof)) {
      const copy = structuredClone(input);
      Reflect.deleteProperty(copy.proofs[role], field);
      assert.throws(() => planPrimaryLive(copy), role + "." + field);
    }
    for (const change of [
      { role: "other" }, { hostname: "other.hns-test" }, { addresses: [] }, { addresses: ["192.0.2.9"] },
      { addresses: ["192.0.2.8", "192.0.2.9"] }, { leafNames: ["*.hns-test"] },
      { leafNames: [proof.hostname, "other.hns-test"] }, { tlsCertSha256: digest(12) },
      { spkiSha256: digest(12) }, { peerCertSha256: "bad" },
    ]) assert.throws(() => planPrimaryLive({ ...input, proofs: { ...proofs, [role]: { ...proof, ...change } } }));
    assert.throws(() => planPrimaryLive({ ...input, proofs: { ...proofs, [role]: undefined } }));
  }
  assert.throws(() => planPrimaryLive({ ...input, writerTls: input.gatewayTls, gatewayTls: input.writerTls }));
  for (const change of [
    { tlsCertFile: site.tls.entrance.tlsCertFile }, { tlsKeyFile: input.gatewayTls.tlsCertFile },
    { tlsKeyFile: site.upstreamCaFile }, { tlsKeyFile: "/manual/writer/key/" },
    { allowedSpkiSha256: [] }, { allowedSpkiSha256: [digest(6), digest(3)] },
    { allowedSpkiSha256: [digest(6), digest(9)] },
  ]) assert.throws(() => planPrimaryLive({ ...input, writerTls: { ...input.writerTls, ...change } }));
  assert.throws(() => planPrimaryLive({ ...input, writerTls: { ...input.writerTls, tlsCertSha256: digest(2) },
    proofs: { ...proofs, writer: { ...proofs.writer, tlsCertSha256: digest(2) } } }));
  assert.throws(() => planPrimaryLive({ ...input,
    proofs: { ...proofs, gateway: { ...proofs.gateway, peerCertSha256: digest(7) } } }));
});

const child = {
  hostPid: 42, hostStartTicks: "1234", hostGroup: 42, hostSession: 42, uid: 1000,
  pidNamespace: "pid:[1]", networkNamespace: "net:[2]",
};
function check(role: Role) {
  const { hostname, peerCertSha256, spkiSha256 } = proofs[role];
  return { role, child, sni: hostname, host: hostname, peerCertSha256, spkiSha256 };
}
const checks = { site: check("site"), writer: check("writer"), gateway: check("gateway") };
const closed = { site: false, live: false };
const siteOnly = { site: true, live: false };

test("synthetic peer checks must agree on the same child and are never carried over", async () => {
  const { planPrimaryLive } = await prototype();
  const plan = planPrimaryLive(input);
  assert.deepEqual(plan.gates(child, {}), closed);
  assert.deepEqual(plan.gates(child, { site: checks.site }), siteOnly);
  assert.deepEqual(plan.gates(child, checks), { site: true, live: true });
  const restarted = { ...child, hostStartTicks: "1235" };
  assert.deepEqual(plan.gates(restarted, checks), closed);
  for (const role of roles) {
    const other = checks[role === "site" ? "gateway" : "site"];
    const withheld = role === "site" ? closed : siteOnly;
    assert.deepEqual(plan.gates(child, { ...checks, [role]: undefined }), withheld);
    for (const change of [
      { child: restarted }, { child: { ...child, networkNamespace: "net:[3]" } },
      { role: other.role }, { peerCertSha256: other.peerCertSha256 }, { spkiSha256: other.spkiSha256 },
      { sni: other.sni }, { host: other.host }, { host: checks[role].host + ":8443" },
    ]) assert.deepEqual(plan.gates(child, { ...checks, [role]: { ...checks[role], ...change } }), withheld);
  }
  assert.deepEqual(plan.gates(child, {}), closed);
});

test("one closed configuration binds the three authorities, slots and loopback routes", async () => {
  const { planPrimaryLive } = await prototype();
  const { configuration } = planPrimaryLive(input);
  assert.match(configuration, /\n  auto_https off\n/);
  assert.match(configuration, /\n    strict_sni_host on\n/);
  assert.match(configuration, /http:\/\/:80 \{\n  respond 421\n\}/);
  assert.doesNotMatch(configuration, /acme|tls internal/);
  const hosts = [...configuration.matchAll(/^"?https:\/\/([\w.-]+)"? \{\n([\s\S]*?)^\}$/gm)];
  assert.deepEqual(hosts.map(m => m[1]), roles.map(r => proofs[r].hostname));
  for (const [index, role] of roles.entries()) {
    const body = hosts[index][2];
    const fd = [3, 9, 11][index];
    assert(body.includes(`  tls /proc/self/fd/${fd} /proc/self/fd/${fd + 1} {\n    protocols tls1.3\n`));
    const guard = /@wrongAuthority expression `!\{http.request.tls.server_name\}.matches\("\(\?i\)([^"]+)"\) \|\| !\{http.request.hostport\}.matches\("\(\?i\)([^"]+)"\)`\n  handle @wrongAuthority \{\n    respond 421/.exec(body);
    assert(guard);
    for (const { hostname: sni } of Object.values(proofs)) {
      for (const { hostname: host } of Object.values(proofs)) {
        for (const port of ["", ":443", ":444"]) {
          assert.equal(new RegExp(guard[1], "i").test(sni) && new RegExp(guard[2], "i").test(host + port),
            sni === proofs[role].hostname && host === sni && port !== ":444");
        }
      }
    }
    assert(body.includes("!file({'root': '/proc/self/fd/8', 'try_files': ['ready']})"));
    assert.match(body, /handle @starting \{\n    respond 503\n  \}/);
    if (role === "site") {
      assert.match(body, /reverse_proxy "https:\/\/127\.0\.0\.1:43443"/);
      assert.match(body, /tls_trust_pool file "\/proc\/self\/fd\/5"/);
      assert.doesNotMatch(body, /17633|remote_ip 172|\['writer'\]|\['gateway'\]/);
    } else {
      for (const marker of ["writer", "gateway"])
        assert(body.includes(` || !file({'root': '/proc/self/fd/8', 'try_files': ['${marker}']})`));
      assert.doesNotMatch(body, /43443|well-known|Authorization/i);
      assert.equal(body.match(/reverse_proxy 127\.0\.0\.1:17633/g)?.length, role === "writer" ? 2 : 1);
      assert(body.includes("header_up X-Real-IP {remote_host}"));
      if (role === "writer") {
        assert(body.includes("@site remote_ip 172.18.0.0/16"));
        assert(body.includes("header_up X-Real-IP 192.0.2.8"));
      } else assert.doesNotMatch(body, /remote_ip|192\.0\.2\.8/);
    }
  }
});

// Off and external have the same ingress. Pin the full bytes of each distinct
// Web2 configuration, including the redirect's signed configuration digest.
test("ordinary Web2 bytes stay fixed with Live off, external or local, with or without redirect", () => {
  const ordinary = {
    ...site, origin: "https://community.example", upstreamServerName: "community.example",
    tls: { kind: "public-acme", directory: "https://issuer.example" },
  };
  const redirected = { ...ordinary, hnsRedirect: site.tls.entrance };
  for (const [selected, expected] of [
    [ordinary, "5fe2cde3ad5850414f2713a27ba07ba8753c0669ec137f976373e3b7a4fc8e5e"],
    [{ ...ordinary, writer }, "a4e6a62018a300a1d80db34ffa3adce8e1b988c49d470dc04ff02db349cb8e44"],
    [redirected, "775bee0142cbc7adb9bf251b2d11fd123751fd4ef83d01e3e742cc9723450238"],
    [{ ...redirected, writer }, "5dce803cf11030ae1fa4afcf329be0183bd62e93bb3f159d1bc7e307452adf81"],
  ] as const) assert.equal(hash(renderPublicIngress(selected)), expected);
});
