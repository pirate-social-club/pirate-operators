/** Offline configuration only. No file, address, certificate, listener or
 * process is verified here. No marker is created and nothing is admitted. */
import assert from "node:assert/strict";
import { exact, object } from "../../packages/community/common.ts";
import { rawDigest, sameProcess, type ProcessIdentity } from "./backend-state.ts";
import type { HnsRedirectTls } from "./hns-redirect-entrance.ts";
import { publicIngressFrom, renderPublicIngress } from "./public-ingress.ts";
import { authorityGuard, sharedRedirectFrom } from "./shared-ingress.ts";
import { writerIngressFrom, writerRoutes } from "./writer-ingress.ts";

const roles = ["site", "writer", "gateway"] as const;
type Role = typeof roles[number];

interface PeerCheck {
  role: Role;
  child: ProcessIdentity;
  sni: string;
  host: string;
  peerCertSha256: string;
  spkiSha256: string;
}

function completeChild(child: ProcessIdentity) {
  return child != null && [child.hostPid, child.hostGroup, child.hostSession].every(n => Number.isSafeInteger(n) && n > 0) &&
    Number.isSafeInteger(child.uid) && child.uid >= 0 &&
    typeof child.hostStartTicks === "string" && /^[0-9]+$/.test(child.hostStartTicks) &&
    /^pid:\[[0-9]+\]$/.test(child.pidNamespace) && /^net:\[[0-9]+\]$/.test(child.networkNamespace);
}

function expectedPeer(role: Role, value: unknown, tls: HnsRedirectTls, address: string) {
  const row = object(value);
  exact(row, ["role", "hostname", "addresses", "leafNames", "tlsCertSha256", "peerCertSha256", "spkiSha256"]);
  assert(row.role === role && row.hostname === tls.hnsHostname, "primary_live_role_mismatch");
  assert.deepEqual(row.addresses, [address], "primary_live_address_mismatch");
  assert.deepEqual(row.leafNames, [tls.hnsHostname], "primary_live_single_leaf_required");
  // The file pin covers PEM. The expected peer digest covers the DER leaf.
  const { peerCertSha256, spkiSha256 } = row;
  assert(row.tlsCertSha256 === tls.tlsCertSha256 && typeof peerCertSha256 === "string" &&
    rawDigest(peerCertSha256) && typeof spkiSha256 === "string" &&
    tls.allowedSpkiSha256.includes(spkiSha256), "primary_live_leaf_mismatch");
  return { hostname: tls.hnsHostname, peerCertSha256, spkiSha256 };
}

function distinct(values: string[]) {
  assert(new Set(values).size === values.length, "primary_live_shared_input");
}

// Descriptors 3..7 retain the primary layout. A fresh, empty directory on 8
// is specific to one child. Both Live routes require all three markers.
const waiting = ["ready", "writer", "gateway"].map(marker =>
  `!file({'root': '/proc/self/fd/8', 'try_files': ['${marker}']})`).join(" || ");

function fileSlots(tls: HnsRedirectTls, certFd: number) {
  return { ...tls, certFd, keyFd: certFd + 1 };
}

function liveSite(files: ReturnType<typeof fileSlots>, routes: string) {
  const { hnsHostname: name, certFd, keyFd } = files;
  return `https://${name} {
  tls /proc/self/fd/${certFd} /proc/self/fd/${keyFd} {
    protocols tls1.3
  }
  header -Server
${authorityGuard(name, 443)}  handle @wrongAuthority {
    respond 421
  }
  @starting expression \`${waiting}\`
  handle @starting {
    respond 503
  }
  handle {
${routes.replace(/^  /gm, "    ")}  }
}
`;
}

export function planPrimaryLive(value: unknown) {
  const row = object(structuredClone(value));
  exact(row, ["site", "writer", "report", "writerTls", "gatewayTls", "proofs"]);
  const site = publicIngressFrom(row.site);
  assert(site.tls.kind === "hns-primary", "primary_live_site_required");
  const writer = writerIngressFrom(row.writer, site);
  const report = object(row.report);
  exact(report, ["site", "swarmNodeUrl", "swarmGatewayUrl"]);
  assert(report.site === site.upstreamServerName && report.swarmNodeUrl === "https://" + writer.writerHost &&
    report.swarmGatewayUrl === "https://" + writer.gatewayHost, "primary_live_writer_report_mismatch");

  // Reuse the second-name and path checks without selecting a redirect.
  const tls = {
    site: site.tls.entrance,
    writer: sharedRedirectFrom(row.writerTls, site),
    gateway: sharedRedirectFrom(row.gatewayTls, site),
  };
  assert(tls.writer.hnsHostname === writer.writerHost && tls.gateway.hnsHostname === writer.gatewayHost,
    "primary_live_tls_name_mismatch");
  distinct(roles.flatMap(role => [tls[role].tlsCertFile, tls[role].tlsKeyFile]));
  distinct(roles.map(role => tls[role].tlsCertSha256));
  distinct(roles.flatMap(role => tls[role].allowedSpkiSha256));

  const proofs = object(row.proofs);
  exact(proofs, roles);
  const expected = (role: Role) => expectedPeer(role, proofs[role], tls[role], writer.siteIpv4);
  const peers = { site: expected("site"), writer: expected("writer"), gateway: expected("gateway") };
  distinct(roles.map(role => peers[role].peerCertSha256));

  const routes = writerRoutes(writer);
  const files = { site: fileSlots(tls.site, 3), writer: fileSlots(tls.writer, 9), gateway: fileSlots(tls.gateway, 11) };
  return {
    origin: site.origin,
    files,
    configuration: renderPublicIngress(site) +
      liveSite(files.writer, routes.writer) + liveSite(files.gateway, routes.gateway),
    // Model one snapshot only. A caller would still have to establish child
    // ownership, perform TLS readbacks and recheck on loss or restart.
    gates(child: ProcessIdentity, checks: Partial<Record<Role, PeerCheck>>) {
      const matches = (role: Role) => {
        const check = checks?.[role], peer = peers[role];
        return check?.role === role && sameProcess(child, check.child ?? null) &&
          check.sni === peer.hostname && check.host === peer.hostname &&
          check.peerCertSha256 === peer.peerCertSha256 && check.spkiSha256 === peer.spkiSha256;
      };
      const siteChecked = completeChild(child) && matches("site");
      return { site: siteChecked, live: siteChecked && matches("writer") && matches("gateway") };
    },
  };
}
