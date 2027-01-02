import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fetchInstallAvailability, type InstallAvailability } from "./availability.ts";

const origin = "https://service.invalid";
const first = "a".repeat(40);
const second = "b".repeat(40);
const digest = "8c7a8d47c93f3f441c0aa473bc0df4be8cd8fd6864eceb7ecb7044568149b45d";
const other = "9".repeat(64);
const configuration = "0x" + "1".repeat(64);
const now = 1_800_000_000;

function snapshot() {
  return {
    schema: "pirate.install-availability/1", serviceOrigin: origin, chainId: 6343,
    configurationSha256: configuration, serviceInterfaceSha256: digest,
    oldestObservation: now - 10, validUntil: now + 20,
    registration: "open", availableSlots: 1, signing: true, publishing: true, recognition: true,
  };
}

function release(sourceHead: string, pin = digest) {
  return { sourceHead, files: { "service-interface.json": pin } };
}

function fixture() {
  const approved = new Map([ [first, release(first)], [second, release(second)] ]);
  const input: InstallAvailability = {
    env: { NETWORK: "testnet", HOSTED_COMMUNITY_CONFIGURATION_SHA256: configuration,
      HOSTED_REGISTRAR_UNTIL: String(now + 120) },
    policy: { serviceOrigin: origin, deployment: { chainId: 6343 } },
    now: () => now, approved, readEvidence: snapshot,
  };
  return { input, approved };
}

function get(input: InstallAvailability, head = first) {
  return fetchInstallAvailability(new Request(origin + "/install/v1/" + head), input);
}

async function unavailable(response: Response) {
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(await response.text(), "");
}

test("approved releases share one remaining slot without reserving it or caching approval", async () => {
  const { input, approved } = fixture();
  const evidence = Object.freeze(snapshot());
  input.readEvidence = (...args) => {
    assert.deepEqual(args, []);
    return evidence;
  };
  for (const sourceHead of [first, second, first]) {
    const response = get(input, sourceHead);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { ready: true, chainId: 6343, sourceHead, serviceInterfaceSha256: digest });
  }
  approved.delete(first);
  await unavailable(get(input));
  assert.equal(get(input, second).status, 200);
});

test("unknown, misindexed and incompatible releases cannot authorize each other", async () => {
  const { input, approved } = fixture();
  await unavailable(get(input, "c".repeat(40)));
  approved.set(first, release(second));
  await unavailable(get(input));
  approved.set(first, release(first, other));
  await unavailable(get(input));
  input.readEvidence = () => ({ ...snapshot(), serviceInterfaceSha256: other });
  await unavailable(get(input));
  await unavailable(get(input, second));
});

test("only anonymous GET at the configured HTTPS origin reads evidence", async () => {
  const { input } = fixture();
  let reads = 0;
  input.readEvidence = () => { reads++; return snapshot(); };
  const url = origin + "/install/v1/" + first;
  for (const request of [
    new Request(origin + "/readiness", { method: "POST" }),
    new Request(url, { method: "POST" }), new Request(url, { method: "HEAD" }),
    new Request(url.replace("https:", "http:")), new Request(url.replace("service.", "foreign.")),
    new Request(url, { headers: { host: "foreign.invalid" } }),
    new Request(url, { headers: { cookie: "session=private" } }),
    new Request(url, { headers: { authorization: "private" } }),
    ...["?site=private", "#fragment", "/", "a"].map(suffix => new Request(url + suffix)),
    new Request(url.slice(0, -1)), new Request(url.replace(first, first.toUpperCase())),
  ]) {
    const response = fetchInstallAvailability(request, input);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(await response.text(), "");
  }
  assert.equal(reads, 0);
});

test("stage, configured chain, active registrar window and deployment identity must agree", async () => {
  const { input } = fixture();
  for (const env of [
    { NETWORK: "mainnet" }, { HOSTED_REGISTRAR_UNTIL: undefined },
    { HOSTED_REGISTRAR_UNTIL: String(now) }, { HOSTED_REGISTRAR_UNTIL: "Infinity" },
    { HOSTED_COMMUNITY_CONFIGURATION_SHA256: "0x" + other },
  ]) await unavailable(get({ ...input, env: { ...input.env, ...env } }));
  await unavailable(get({ ...input, policy: { ...input.policy, deployment: { chainId: 31337 } } }));
  await unavailable(get({ ...input, now: () => NaN }));
});

test("missing, inconsistent or expired observations and individual outages all close availability", async () => {
  const { input } = fixture();
  const valid = snapshot();
  for (const key of Object.keys(valid)) {
    const partial: Record<string, unknown> = { ...valid };
    delete partial[key];
    await unavailable(get({ ...input, readEvidence: () => partial }));
  }
  for (const change of [
    { schema: "fixture" }, { serviceOrigin: "https://foreign.invalid" }, { chainId: 1 },
    { oldestObservation: now - 90 }, { oldestObservation: now + 1 }, { oldestObservation: "recent" },
    { validUntil: now }, { validUntil: NaN }, { registration: "closed" },
    ...[0, -1, 0.1, "1", Infinity, Number.MAX_SAFE_INTEGER + 1].map(availableSlots => ({ availableSlots })),
    { signing: false }, { publishing: false }, { recognition: false }, { signing: "true" },
    { ready: false }, { balance: "private" },
  ]) await unavailable(get({ ...input, readEvidence: () => ({ ...valid, ...change }) }));
  assert.equal(get({ ...input, readEvidence: () => ({ ...valid, oldestObservation: now - 89 }) }).status, 200);
  assert.equal(get(input).status, 200);
  input.readEvidence = () => { throw new Error("private failure"); };
  await unavailable(get(input));
  input.readEvidence = () => undefined;
  await unavailable(get(input));
  input.readEvidence = () => valid;
  input.now = () => now + 20;
  await unavailable(get(input));
});

// Supply a reviewed bootstrap.py when checking the installer join offline.
// Replace only curl's transport. Run the actual readiness parser on each reply.
test("installer accepts both supported releases and rejects closed service", {
  skip: !process.env.INSTALL_BOOTSTRAP && "set INSTALL_BOOTSTRAP to a reviewed bootstrap.py",
}, async () => {
  const { input } = fixture();
  const results: [string, string, number, string][] = [];
  for (const head of [first, second, first, second, first]) {
    if (results.length === 2) input.readEvidence = () => ({ ...snapshot(), oldestObservation: now - 89 });
    if (results.length === 3) input.readEvidence = () => ({ ...snapshot(), availableSlots: 0 });
    if (results.length === 4) input.readEvidence = () => ({ ...snapshot(), oldestObservation: now - 90 });
    const reply = get(input, head);
    const expected = results.length < 3 ? 200 : 503;
    assert.equal(reply.status, expected);
    results.push([origin + "/install/v1/" + head, head, expected, await reply.text()]);
  }
  const check = spawnSync("/usr/bin/python3", ["-IB", "-c", `
import hashlib, io, json, runpy, subprocess, sys
from pathlib import Path
from unittest.mock import patch
# Only the reviewed legacy bootstrap exits on refusal and returns None on success.
legacy = hashlib.sha256(Path(sys.argv[1]).read_bytes()).hexdigest() == "bb34ea4c1a2769279f342d4476d65f5bfb4acad465adf0bb9b4faf31fd1960a4"
readiness = runpy.run_path(sys.argv[1])["readiness"]
for url, head, status, body in json.loads(sys.argv[2]):
    data = (body + str(status)).encode()
    with patch.object(subprocess, "Popen") as popen, patch.object(subprocess, "run") as run:
        request = popen.return_value.__enter__.return_value
        request.stdout = io.BytesIO(data)
        request.wait.return_value = 0
        run.return_value = subprocess.CompletedProcess([], 0, data)
        try:
            ready = readiness(url, head)
        except SystemExit as error:
            if not legacy or status == 200 or "unavailable" not in str(error):
                raise AssertionError("unexpected installer exit") from error
        else:
            if legacy:
                assert status == 200 and ready is None
            else:
                assert ready is (status == 200), (head, status, ready)
        (run if legacy else popen).assert_called_once()
`, process.env.INSTALL_BOOTSTRAP!, JSON.stringify(results)], { encoding: "utf8", timeout: 10000 });
  if (check.error) throw check.error;
  assert.equal(check.status, 0, check.stderr);
});
