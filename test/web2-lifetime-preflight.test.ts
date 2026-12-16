import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  TEN_YEAR_OWNER_WINDOW_MS as PROVISION_TEN_YEAR_MS,
  TEN_YEAR_OWNER_WINDOW_SECONDS as PROVISION_TEN_YEAR_SECONDS,
} from "../deploy/linux/web2-host-provision.ts";
import {
  evaluateProvisioningLifetimes,
  formatLifetimePreflightReport,
  MIN_LIFECYCLE_WINDOW_MS,
  MIN_LIFECYCLE_WINDOW_SECONDS,
  NAMED_ONE_USE_EXEMPTIONS,
  runWeb2LifetimePreflightCli,
  TEN_YEAR_OWNER_WINDOW_MS,
  TEN_YEAR_OWNER_WINDOW_SECONDS,
  type ProvisioningLifetimeBundle,
} from "../deploy/linux/web2-lifetime-preflight.ts";

function mintEphemeralSelfSignedCert(dir: string, label: string, days: number): string {
  const keyFile = join(dir, `${label}-key.pem`);
  const certFile = join(dir, `${label}-cert.pem`);
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-days",
      String(days),
      "-subj",
      `/CN=${label}.127.0.0.1`,
      "-keyout",
      keyFile,
      "-out",
      certFile,
    ],
    { stdio: "ignore" },
  );
  return certFile;
}

async function createTempFixture(t: test.TestContext): Promise<{
  dir: string;
  nowMs: number;
  nowSec: number;
  cert10y: string;
  ca10y: string;
  ingressCa10y: string;
  cert1d: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), "pirate-lifetime-preflight-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const cert10y = mintEphemeralSelfSignedCert(dir, "upstream-10y", 3650);
  const ca10y = mintEphemeralSelfSignedCert(dir, "upstream-ca-10y", 3650);
  const ingressCa10y = mintEphemeralSelfSignedCert(dir, "ingress-ca-10y", 3650);
  const cert1d = mintEphemeralSelfSignedCert(dir, "upstream-1d", 1);
  const nowMs = Date.now() + 2_000;
  return { dir, nowMs, nowSec: Math.floor(nowMs / 1_000), cert10y, ca10y, ingressCa10y, cert1d };
}

function makePassingBundle(fx: {
  nowMs: number;
  nowSec: number;
  cert10y: string;
  ca10y: string;
  ingressCa10y: string;
}): ProvisioningLifetimeBundle {
  return {
    hostProvisionConfig: {
      tls: {
        upstreamCaFile: fx.ca10y,
        canonicalIngressCaFile: fx.ingressCa10y,
      },
      wizard: {
        policy: {
          inviteMaxSeconds: 86_400,
          challengeSeconds: 3_600,
          maxSafeBlockAgeSeconds: 300,
        },
        deployment: {
          freshness: { maxSafeBlockAgeSeconds: 300 },
        },
      },
      bindingPolicyBody: {
        issuedAt: fx.nowMs,
        expiresAt: fx.nowMs + TEN_YEAR_OWNER_WINDOW_MS,
        graph: { tls: { certificateFile: fx.cert10y } },
      },
    },
    ownerPublishingGrant: {
      validFrom: fx.nowSec - 60,
      expiresAt: fx.nowSec + TEN_YEAR_OWNER_WINDOW_SECONDS,
    },
    danceOwnerWindow: {
      validFromSeconds: fx.nowSec - 60,
      expiresAtSeconds: fx.nowSec + TEN_YEAR_OWNER_WINDOW_SECONDS,
    },
    directoryRegistrar: {
      validUntil: fx.nowSec + TEN_YEAR_OWNER_WINDOW_SECONDS,
    },
  };
}

test("constants match 5-year floor and shared 10-year owner window from web2-host-provision", () => {
  assert.equal(TEN_YEAR_OWNER_WINDOW_SECONDS, PROVISION_TEN_YEAR_SECONDS);
  assert.equal(TEN_YEAR_OWNER_WINDOW_MS, PROVISION_TEN_YEAR_MS);
  assert.equal(MIN_LIFECYCLE_WINDOW_SECONDS, 157_680_000);
  assert.equal(MIN_LIFECYCLE_WINDOW_MS, 157_680_000_000);
  assert.equal(TEN_YEAR_OWNER_WINDOW_SECONDS, 315_360_000);
  assert.equal(NAMED_ONE_USE_EXEMPTIONS.length, 18);
  for (const name of [
    "web2_dns_challenge",
    "hns_directory_verification",
    "reward_claim_expiry_30d",
    "reward_offer_window",
    "reward_verification_intent",
    "ens_mirror_ipns_ttl_168h",
    "live_swarm_postage_batch_ttl_7d",
    "live_swarm_transport_stability_72h",
  ]) {
    assert(NAMED_ONE_USE_EXEMPTIONS.some((e) => e.name === name), `missing exemption ${name}`);
  }
  const dnsChallenge = NAMED_ONE_USE_EXEMPTIONS.find((e) => e.name === "web2_dns_challenge");
  assert.equal(dnsChallenge?.capSeconds, 604_800);
  assert.equal(dnsChallenge?.impact, "discovery");
});

test("10-year X.509 certs and 10-year binding policy, grant, Approval 4, and registrar pass", async (t) => {
  const fx = await createTempFixture(t);
  const report = await evaluateProvisioningLifetimes(makePassingBundle(fx), { nowMs: fx.nowMs });
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
  assert.equal(report.refusals.length, 0);
  assert.equal(report.maxSafeBlockAge.status, "PASS");

  for (const name of [
    "binding_policy",
    "host_admission",
    "owner_publishing_grant",
    "dance_owner_window",
    "directory_registrar",
    "upstream_tls_cert",
    "upstream_ca_cert",
    "canonical_ingress_ca_cert",
  ]) {
    const row = report.windows.find((w) => w.name === name);
    assert(row, `expected lifecycle window ${name}`);
    assert.equal(row.status, "PASS");
    assert(row.notAfterIso && row.notAfterIso.endsWith("Z"));
    assert(row.remainingSeconds !== null && row.remainingSeconds >= MIN_LIFECYCLE_WINDOW_SECONDS);
  }

  const formatted = formatLifetimePreflightReport(report);
  assert.match(formatted, /PASS/);
  assert(formatted.includes("Declared, not inspected:"), "expected Declared, not inspected: header");
  assert.equal(
    report.windows.find((w) => w.name === "host_admission")?.detail,
    "inferred from binding policy, admission not read",
  );
  for (const exemption of NAMED_ONE_USE_EXEMPTIONS) {
    assert(formatted.includes(exemption.name), `expected exemption ${exemption.name} in report`);
    const row = report.exemptions.find((e) => e.name === exemption.name);
    assert(row && row.status === "EXEMPT_ONE_USE", `expected ${exemption.name} to pass as EXEMPT_ONE_USE`);
    if (exemption.name !== "hosted_enrollment_invite" && exemption.name !== "hosted_enrollment_challenge") {
      assert.equal(row.notBeforeIso, null, `expected null notBeforeIso on uninspected ${exemption.name}`);
      assert.equal(row.notAfterIso, null, `expected null notAfterIso on uninspected ${exemption.name}`);
    }
  }
  assert.equal(
    report.exemptions.find((e) => e.name === "web2_directory_verification")?.detail,
    "on-chain 30d MAX_WEB2_AGE cap; requires Directory recheck runner",
  );
  const dnsChallengeRow = report.exemptions.find((e) => e.name === "web2_dns_challenge");
  assert.equal(dnsChallengeRow?.status, "EXEMPT_ONE_USE");
  assert.equal(dnsChallengeRow?.notBeforeIso, null);
  assert.equal(dnsChallengeRow?.notAfterIso, null);
  assert.equal(dnsChallengeRow?.detail, "one-use 7d DNS ownership verification challenge");
  assert.equal(
    report.exemptions.find((e) => e.name === "hns_directory_verification")?.detail,
    "on-chain 1d HNS verification cap; requires Directory recheck runner",
  );
  assert.equal(
    report.exemptions.find((e) => e.name === "ens_mirror_ipns_ttl_168h")?.detail,
    "168h ENS mirror IPNS TTL; requires IPNS republish runner (Stream H)",
  );
  assert.equal(
    report.exemptions.find((e) => e.name === "public_acme_tls")?.detail,
    "~90d public HTTPS cert; requires Caddy ACME auto-renewal",
  );
});

test("1-day X.509 upstream TLS cert is refused", async (t) => {
  const fx = await createTempFixture(t);
  const bundle = makePassingBundle(fx);
  const hostCfg = bundle.hostProvisionConfig as {
    bindingPolicyBody: { graph: { tls: { certificateFile: string } } };
  };
  hostCfg.bindingPolicyBody.graph.tls.certificateFile = fx.cert1d;

  const report = await evaluateProvisioningLifetimes(bundle, { nowMs: fx.nowMs });
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 1);
  const certRow = report.windows.find((w) => w.name === "upstream_tls_cert");
  assert(certRow);
  assert.equal(certRow.status, "REFUSE_UNDER_5_YEARS");
  assert.equal(certRow.impact, "site/restart/publish");
  assert(certRow.remainingDays !== null && certRow.remainingDays < 2);
});

test("12-hour Approval 3 grant is refused", async (t) => {
  const fx = await createTempFixture(t);
  const bundle = makePassingBundle(fx);
  bundle.ownerPublishingGrant = {
    validFrom: fx.nowSec - 60,
    expiresAt: fx.nowSec + 12 * 3_600,
  };

  const report = await evaluateProvisioningLifetimes(bundle, { nowMs: fx.nowMs });
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 1);
  const grantRow = report.windows.find((w) => w.name === "owner_publishing_grant");
  assert(grantRow);
  assert.equal(grantRow.status, "REFUSE_UNDER_5_YEARS");
  assert.equal(grantRow.impact, "publish");
});

test("second-scaled binding policy timestamp is refused as unit mismatch", async (t) => {
  const fx = await createTempFixture(t);
  const bundle = makePassingBundle(fx);
  const hostCfg = bundle.hostProvisionConfig as {
    bindingPolicyBody: { issuedAt: number; expiresAt: number };
  };
  hostCfg.bindingPolicyBody.expiresAt = fx.nowSec + TEN_YEAR_OWNER_WINDOW_SECONDS;

  const report = await evaluateProvisioningLifetimes(bundle, { nowMs: fx.nowMs });
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 1);
  const bpRow = report.windows.find((w) => w.name === "binding_policy");
  assert(bpRow);
  assert.equal(bpRow.status, "REFUSE_UNIT_MISMATCH");
});

test("maxSafeBlockAgeSeconds accepts matching decimal string and refuses mismatch", async (t) => {
  const fx = await createTempFixture(t);
  const matching = makePassingBundle(fx);
  const matchCfg = matching.hostProvisionConfig as {
    wizard: {
      policy: { maxSafeBlockAgeSeconds: number };
      deployment: { freshness: { maxSafeBlockAgeSeconds: number | string } };
    };
  };
  matchCfg.wizard.policy.maxSafeBlockAgeSeconds = 600;
  matchCfg.wizard.deployment.freshness.maxSafeBlockAgeSeconds = "600";

  const okReport = await evaluateProvisioningLifetimes(matching, { nowMs: fx.nowMs });
  assert.equal(okReport.ok, true);
  assert.equal(okReport.exitCode, 0);
  assert.equal(okReport.maxSafeBlockAge.status, "PASS");
  assert.equal(okReport.maxSafeBlockAge.policySeconds, 600);
  assert.equal(okReport.maxSafeBlockAge.deploymentFreshnessSeconds, 600);

  const mismatching = makePassingBundle(fx);
  const mismatchCfg = mismatching.hostProvisionConfig as {
    wizard: {
      policy: { maxSafeBlockAgeSeconds: number };
      deployment: { freshness: { maxSafeBlockAgeSeconds: number | string } };
    };
  };
  mismatchCfg.wizard.policy.maxSafeBlockAgeSeconds = 600;
  mismatchCfg.wizard.deployment.freshness.maxSafeBlockAgeSeconds = "300";

  const badReport = await evaluateProvisioningLifetimes(mismatching, { nowMs: fx.nowMs });
  assert.equal(badReport.ok, false);
  assert.equal(badReport.exitCode, 1);
  assert.equal(badReport.maxSafeBlockAge.status, "REFUSE_MAX_SAFE_BLOCK_AGE_MISMATCH");
  assert.equal(badReport.maxSafeBlockAge.policySeconds, 600);
  assert.equal(badReport.maxSafeBlockAge.deploymentFreshnessSeconds, 300);
});

test("missing upstream CA and invalid X.509 file are refused", async (t) => {
  const fx = await createTempFixture(t);
  const bundle = makePassingBundle(fx);
  const badCertPath = join(fx.dir, "corrupt-cert.pem");
  await writeFile(badCertPath, "not-a-certificate-payload\n", "utf8");
  const hostCfg = bundle.hostProvisionConfig as {
    tls: { upstreamCaFile?: string };
    bindingPolicyBody: { graph: { tls: { certificateFile: string } } };
  };
  delete hostCfg.tls.upstreamCaFile;
  hostCfg.bindingPolicyBody.graph.tls.certificateFile = badCertPath;

  const report = await evaluateProvisioningLifetimes(bundle, { nowMs: fx.nowMs });
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 1);
  assert.equal(report.windows.find((w) => w.name === "upstream_ca_cert")?.status, "REFUSE_MISSING");
  assert.equal(report.windows.find((w) => w.name === "upstream_tls_cert")?.status, "REFUSE_X509_PARSE");
});

test("upgrade successor policy passes with bounded one-use restartDeadlineAt and refuses out-of-window deadline", async (t) => {
  const fx = await createTempFixture(t);
  const passing = makePassingBundle(fx);
  passing.upgrade = {
    successorPolicy: { issuedAt: fx.nowMs, expiresAt: fx.nowMs + TEN_YEAR_OWNER_WINDOW_MS },
    approval: { issuedAt: fx.nowMs, restartDeadlineAt: fx.nowMs + 3_600_000 },
  };
  const okReport = await evaluateProvisioningLifetimes(passing, { nowMs: fx.nowMs });
  assert.equal(okReport.ok, true);
  assert.equal(okReport.windows.find((w) => w.name === "upgrade_successor_policy")?.status, "PASS");
  assert.equal(
    okReport.exemptions.find((e) => e.name === "upgrade_approval_restart_deadline")?.status,
    "EXEMPT_ONE_USE",
  );

  const failing = makePassingBundle(fx);
  failing.upgrade = {
    successorPolicy: { issuedAt: fx.nowMs, expiresAt: fx.nowMs + TEN_YEAR_OWNER_WINDOW_MS },
    approval: { issuedAt: fx.nowMs, restartDeadlineAt: fx.nowMs + TEN_YEAR_OWNER_WINDOW_MS + 60_000 },
  };
  const badReport = await evaluateProvisioningLifetimes(failing, { nowMs: fx.nowMs });
  assert.equal(badReport.ok, false);
  assert.equal(
    badReport.exemptions.find((e) => e.name === "upgrade_approval_restart_deadline")?.status,
    "REFUSE_RESTART_DEADLINE_OUTSIDE_WINDOW",
  );
});

test("CLI runs in text and json modes with exitCode 0 on pass and 1 on refuse", async (t) => {
  const fx = await createTempFixture(t);
  const passPath = join(fx.dir, "pass-bundle.json");
  await writeFile(passPath, JSON.stringify(makePassingBundle(fx)), "utf8");

  let jsonOut = "";
  const passRes = await runWeb2LifetimePreflightCli(
    ["--bundle", passPath, "--json", "--now-ms", String(fx.nowMs)],
    { stdout: (s) => (jsonOut += s), stderr: () => {} },
  );
  assert.equal(passRes.ok, true);
  assert.equal(passRes.exitCode, 0);
  const parsed = JSON.parse(jsonOut) as { ok: boolean; exitCode: number };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.exitCode, 0);

  const failBundle = makePassingBundle(fx);
  failBundle.ownerPublishingGrant = { validFrom: fx.nowSec - 60, expiresAt: fx.nowSec + 3_600 };
  const failPath = join(fx.dir, "fail-bundle.json");
  await writeFile(failPath, JSON.stringify(failBundle), "utf8");

  let textOut = "";
  const failRes = await runWeb2LifetimePreflightCli(
    ["--bundle", failPath, "--now-ms", String(fx.nowMs)],
    { stdout: (s) => (textOut += s), stderr: () => {} },
  );
  assert.equal(failRes.ok, false);
  assert.equal(failRes.exitCode, 1);
  assert.match(textOut, /REFUSE_UNDER_5_YEARS/);
});

test("future issuedAt is refused with REFUSE_NOT_YET_VALID on binding_policy, host_admission, and upgrade_successor_policy", async (t) => {
  const fx = await createTempFixture(t);
  const futureIssued = fx.nowMs + 60_000;
  const futureExpires = futureIssued + TEN_YEAR_OWNER_WINDOW_MS;

  const bpBundle = makePassingBundle(fx);
  const bpCfg = bpBundle.hostProvisionConfig as {
    bindingPolicyBody: { issuedAt: number; expiresAt: number };
  };
  bpCfg.bindingPolicyBody.issuedAt = futureIssued;
  bpCfg.bindingPolicyBody.expiresAt = futureExpires;
  const bpReport = await evaluateProvisioningLifetimes(bpBundle, { nowMs: fx.nowMs });
  assert.equal(bpReport.ok, false);
  assert.equal(bpReport.windows.find((w) => w.name === "binding_policy")?.status, "REFUSE_NOT_YET_VALID");

  const admBundle = makePassingBundle(fx);
  admBundle.hostAdmission = { issuedAt: futureIssued, expiresAt: futureExpires };
  const admReport = await evaluateProvisioningLifetimes(admBundle, { nowMs: fx.nowMs });
  assert.equal(admReport.ok, false);
  assert.equal(admReport.windows.find((w) => w.name === "host_admission")?.status, "REFUSE_NOT_YET_VALID");

  const upgBundle = makePassingBundle(fx);
  upgBundle.upgrade = {
    successorPolicy: { issuedAt: futureIssued, expiresAt: futureExpires },
  };
  const upgReport = await evaluateProvisioningLifetimes(upgBundle, { nowMs: fx.nowMs });
  assert.equal(upgReport.ok, false);
  assert.equal(upgReport.windows.find((w) => w.name === "upgrade_successor_policy")?.status, "REFUSE_NOT_YET_VALID");
});

test("--require-host-admission refuses when hostAdmission is absent and passes when present", async (t) => {
  const fx = await createTempFixture(t);
  const withoutAdm = makePassingBundle(fx);
  const withoutPath = join(fx.dir, "without-adm.json");
  await writeFile(withoutPath, JSON.stringify(withoutAdm), "utf8");

  let refusedOut = "";
  const refusedCli = await runWeb2LifetimePreflightCli(
    ["--bundle", withoutPath, "--require-host-admission", "--now-ms", String(fx.nowMs)],
    { stdout: (s) => (refusedOut += s), stderr: () => {} },
  );
  assert.equal(refusedCli.ok, false);
  assert.equal(refusedCli.exitCode, 1);
  assert.equal(refusedCli.report?.windows.find((w) => w.name === "host_admission")?.status, "REFUSE_MISSING");
  assert.match(refusedOut, /host admission is required \(--require-host-admission\)/);

  const withAdm = makePassingBundle(fx);
  withAdm.hostAdmission = { issuedAt: fx.nowMs, expiresAt: fx.nowMs + TEN_YEAR_OWNER_WINDOW_MS };
  const withPath = join(fx.dir, "with-adm.json");
  await writeFile(withPath, JSON.stringify(withAdm), "utf8");

  const passedCli = await runWeb2LifetimePreflightCli(
    ["--bundle", withPath, "--require-host-admission", "--now-ms", String(fx.nowMs)],
    { stdout: () => {}, stderr: () => {} },
  );
  assert.equal(passedCli.ok, true);
  assert.equal(passedCli.exitCode, 0);
  assert.equal(passedCli.report?.windows.find((w) => w.name === "host_admission")?.status, "PASS");
});
