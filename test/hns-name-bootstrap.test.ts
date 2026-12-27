// Only for the isolated named lane. The shell fixture must never run on the host.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const directory = join(import.meta.dirname, "fixtures/hns-name-bootstrap");
const payload = join(directory, "user-data.sh");
const digest = "5025d07f32e4925d4cf01ff8257523d80e3e1a551ee079a436c295fa906714d1";
const v2Blob = "0b32819283d1e4cac7cc2c217a0bc5ef7d336316";
const oldDigest = "776b66fb728768e3f69cbcfcfc4a5dcde686cd7ae0fd043f938e280bc0f42320";
const image = "sha256:" + "1".repeat(64);
const id = "2".repeat(64);
const restart = "docker update --restart=unless-stopped " + id;
const stop = "docker stop -t 180 " + id;
const disarm = "docker update --restart=no " + id;
const probe = "docker exec -i " + id + " node --input-type=module -";
const selected = process.env.RUN === "lane-tests.mjs run root" && !!process.env.GITHUB_STEP_SUMMARY;
const options = { skip: !selected && "requires the offline named runner", timeout: 90_000 };

type Result = {
  observations: string[]; code: number; output: string; errors: string; reads: string[]; calls: string[];
  policy: string; marker: string; sources: string; image: string; container: string; recipe: string;
};

type Boot = { blocked: boolean; pre: Result | null; start: Result | null; marker: string };
type Recovery = [Result, Result, Result, Boot, Boot, Boot, Result];

function simulate(scenario: "recovery", previous?: boolean): Recovery;
function simulate(scenario: string, previous?: boolean): Result[];
function simulate(scenario: string, previous = false): Result[] | Recovery {
  assert.equal(process.platform, "linux");
  assert.equal(process.arch, "x64");
  assert.equal(process.getuid?.(), 0);
  assert.deepEqual(Object.keys(networkInterfaces()), ["lo"]);
  assert.equal(process.env.PIRATE_HSD_REGTEST_IMAGE, undefined);
  const raw = readFileSync(payload);
  assert.equal(raw.length, 12343);
  const input = previous ? execFileSync("git", [
    "cat-file", "blob", v2Blob,
  ], { env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" } }) : Buffer.alloc(0);
  if (previous) {
    assert.equal(input.length, 12343);
    assert.equal(createHash("sha256").update(input).digest("hex"), "5025d07f32e4925d4cf01ff8257523d80e3e1a551ee079a436c295fa906714d1");
  }
  assert.equal(statSync(payload).mode & 0o111, 0);
  assert.equal(createHash("sha256").update(raw).digest("hex"), digest);
  const child = spawnSync("/usr/bin/python3", ["-I", join(directory, "isolate.py"), scenario, process.execPath], {
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TMPDIR: process.env.TMPDIR },
    input, encoding: "utf8", timeout: 75_000, maxBuffer: 1024 * 1024,
  });
  assert.equal(child.status, 0, child.stderr.slice(-600) || "simulation failed or timed out");
  return JSON.parse(child.stdout);
}

function refused(r: Result, phase: string, expectedPolicy = "no") {
  assert.equal(r.code, 1);
  assert.ok(r.errors.includes("HNS setup failed at " + phase + "."), r.errors.slice(-300));
  assert.doesNotMatch(r.output, /Local service responded/);
  assert.equal(r.policy, expectedPolicy);
}

test("simulated install checks the stale block without declaring sync and preserves data on rerun", options, (t) => {
  const [r, again] = simulate("success");
  assert.equal(r.code, 0, r.errors.slice(-400));
  assert.equal(r.recipe, "5880625ccbd95190a5aa48764d37dec30c8dc7e03787304eeba63c661d01e2af");
  assert.deepEqual(r.sources.split("\n"), ["noble", "noble-updates", "noble-security"].map(suite =>
    "deb [arch=amd64 signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://snapshot.ubuntu.com/ubuntu/20261215T000000Z/ " + suite + " main universe"));
  assert.equal(r.image, image);
  assert.equal(r.container, id);
  assert.equal(r.policy, "unless-stopped");
  const create = [
    "docker create --name hns-validator --network bridge --pull=never --restart=no",
    "--user 62000:62000 --env HOME=/chain --read-only --tmpfs /tmp:rw,nosuid,nodev,size=64m",
    "--mount type=bind,src=/var/lib/hns-chain,dst=/chain --cap-drop ALL --security-opt no-new-privileges",
    "--stop-signal SIGINT --stop-timeout 180 --log-opt max-size=5m --log-opt max-file=3",
    "--entrypoint node", image, "node_modules/hsd/bin/hsd --network=main",
    "--memory=false --prefix=/chain --prune=true --checkpoints=false --no-wallet=true",
    "--listen=false --upnp=false --host=127.0.0.1 --http-host=127.0.0.1 --http-port=12037",
    "--ns-host=127.0.0.1 --rs-host=127.0.0.1 --cors=false --log-file=false --log-level=warning",
  ].join(" ");
  let index = -1;
  for (const call of [
    "systemctl mask --now ssh.socket ssh.service", "apt-get ", "systemctl enable --now hns-ingress.service",
    "nft list chain inet hns_input incoming", "nft list chain inet hns_input transit",
    "systemctl enable --now docker.service", "git -C source -c fetch.fsckObjects=true fetch ",
    "git hash-object context/package.json", "git hash-object context/package-lock.json",
    "docker build --load --platform linux/amd64 --iidfile image.id --tag hns-local:bootstrap context",
    "docker image inspect --format {{.Id}} hns-local:bootstrap",
    "docker image inspect --format {{.Id}} {{.Os}}/{{.Architecture}} " + image, "chown 62000:62000 /var/lib/hns-chain",
    create, "docker inspect -f {{.Image}} " + id, "docker start " + id, probe, probe, restart, probe,
  ]) {
    index = r.calls.findIndex((value, i) => i > index && value.startsWith(call));
    assert.ok(index >= 0, "missing or out of order: " + call);
  }
  assert.deepEqual(r.calls.filter(c => c.startsWith("docker create ")), [create]);
  assert.deepEqual(r.calls.filter(c => c.startsWith("docker update ")), [restart]);
  assert.deepEqual(r.reads, ["info", "block", "info", "block", "info", "block"]);
  const report = JSON.stringify({ network: "main", version: "8.0.0", height: 42, tip: "f".repeat(64),
    tipUTC: "2021-01-01T00:00:00.000Z", progress: 1, outbound: 3 });
  assert.deepEqual(r.output.trim().split("\n"), [
    "synthetic disk", "service=running restarts=0 policy=no", report,
    "synthetic disk", "service=running restarts=0 policy=unless-stopped", report,
    "Local service responded. Sync and source independence still require verification.",
  ]);
  refused(again, "platform", "unless-stopped");
  assert.equal(again.marker, "sentinel");
  assert.equal(again.container, id);
  assert.equal(again.image, image);
  assert.deepEqual(again.calls, ["uname -m", "dpkg --print-architecture"]);
  t.diagnostic("Simulated only, SHA-256 " + digest + ", three local readbacks, rerun stopped before setup");
});

for (const [phase, scenarios] of Object.entries({
  platform: ["arch", "release", "serial", "space", "collision", "existing", "linked"],
  packages: ["apt"], firewall: ["firewall"], source: ["commit", "meta", "lock", "extracted", "extractedLock"],
  build: ["build", "image", "platform", "missingID"],
})) {
  for (const scenario of scenarios) {
    test("simulated setup refuses " + scenario + " before creation", options, () => {
      const [r] = simulate(scenario);
      refused(r, phase);
      assert.equal(r.marker, scenario === "existing" ? "sentinel" : "");
      assert.equal(r.container, "");
      assert.deepEqual(r.calls.filter(c => /^docker (create|start|stop|update) /.test(c)), []);
      assert.deepEqual(r.reads, []);
    });
  }
}

for (const scenario of ["network", "spv", "prune", "inbound", "tip", "wallet", "exposure", "dns",
  "block", "identity", "startup", "stop", "persistence", "bare75", "coldWallet"]) {
  test("simulated failure handles " + scenario + " and preserves chain data", options, () => {
    const [r] = simulate(scenario);
    const late = scenario === "persistence";
    refused(r, late ? "persistence" : "health");
    assert.equal(r.marker, "sentinel");
    assert.equal(r.container, id);
    assert.deepEqual(r.calls.slice(-2), [disarm, stop]);
    assert.deepEqual(r.calls.filter(c => c.startsWith("docker update ")), late ? [restart, disarm] : [disarm]);
    assert.equal(r.errors.includes("Stop unconfirmed. Isolate VM."), scenario === "stop");
    assert.equal(r.calls.filter(c => c === probe).length, scenario === "identity" ? 0 : late ? 3 : 1);
    const responses = ["identity", "startup", "stop", "bare75", "wallet", "dns", "exposure", "coldWallet"].includes(scenario) ? [] :
      scenario === "block" ? ["info", "block"] : ["info"];
    assert.deepEqual(r.reads, late ? ["info", "block", "info", "block"] : responses);
  });
}

for (const scenario of ["walletOnce", "modeOnce", "identityOnce", "blockOnce"]) {
  test("first contradiction is final even when later samples are healthy: " + scenario, options, () => {
    const [old] = simulate(scenario, true);
    assert.equal(old.code, 0, old.errors.slice(-400));
    assert.equal(old.policy, "unless-stopped");
    assert.equal(old.calls.filter(c => c === "sleep 5").length, 2);
    assert.deepEqual(old.reads.slice(-6), ["info", "block", "info", "block", "info", "block"]);
    const [r] = simulate(scenario);
    refused(r, "health");
    assert.match(r.errors, /readback rejected at sample 1/);
    assert.equal(r.calls.filter(c => c === "sleep 5").length, 1);
    assert.deepEqual(r.reads, scenario === "blockOnce" ? ["info", "block"] : scenario === "modeOnce" ? ["info"] : []);
    assert.ok(!r.calls.includes(restart));
    assert.deepEqual(r.calls.slice(-2), [disarm, stop]);
    assert.equal(r.marker, "sentinel");
  });
}

test("a consistent alternative tag cannot replace the build ID", options, () => {
  const [old] = simulate("wrongTag", true);
  assert.equal(old.code, 0, old.errors.slice(-400));
  assert.equal(old.image, "sha256:" + "3".repeat(64));
  assert.equal(old.policy, "unless-stopped");
  const [r] = simulate("wrongTag");
  refused(r, "build");
  assert.equal(r.image, image);
  assert.equal(r.container, "");
  assert.ok(!r.calls.some(c => c.startsWith("docker create ")));
});

test("a container bound to another image never starts", options, () => {
  const [r] = simulate("createdID");
  refused(r, "start");
  assert.ok(!r.calls.includes("docker start " + id));
  assert.deepEqual(r.calls.slice(-2), [disarm, stop]);
  assert.equal(r.marker, "");
});

test("a missing listener plus connection refusal permits bounded warm-up", options, () => {
  const [r] = simulate("warm");
  assert.equal(r.code, 0, r.errors.slice(-400));
  assert.match(r.errors, /RPC not listening at sample 1\./);
  assert.equal(r.calls.filter(c => c === probe).length, 4);
  assert.equal(r.policy, "unless-stopped");
  const [cold] = simulate("cold");
  refused(cold, "health");
  assert.match(cold.errors, /RPC not listening at sample 24\./);
  assert.equal(cold.calls.filter(c => c === probe).length, 24);
  assert.deepEqual(cold.reads, []);
  assert.deepEqual(cold.calls.slice(-2), [disarm, stop]);
  assert.ok(!cold.calls.includes(restart));
});

test("separate service health and simulated restoration after filter failure", options, (t) => {
  for (const previous of [true, false]) {
    const [install, dockerDown, filterDown, failed, partial, clean, status] = simulate("recovery", previous);
    assert.equal(install.code, 0, install.errors.slice(-400));
    assert.equal(install.policy, "unless-stopped");
    for (const sample of [dockerDown, filterDown]) {
      assert.equal(sample.code, previous ? 0 : 1);
      assert.deepEqual(sample.reads, previous ? ["info", "block"] : []);
    }
    assert.equal(failed.blocked, !previous);
    assert.equal(failed.pre, null);
    assert.equal(partial.blocked, false);
    if (!previous) {
      assert.equal(partial.pre?.code, 1);
      assert.ok(partial.pre?.calls.includes("nft list chain inet hns_input transit"));
      assert.equal(clean.pre?.code, 0);
      assert.deepEqual(clean.pre?.calls, [
        "systemctl is-active --quiet hns-ingress.service",
        "nft list chain inet hns_input incoming", "nft list chain inet hns_input transit",
      ]);
    }
    for (const boot of [failed, partial, clean]) {
      assert.equal(boot.marker, "preserved");
      if (previous || boot === clean) {
        assert.equal(boot.start?.code, 0);
        assert.deepEqual(boot.start?.calls, ["docker start " + id]);
      } else assert.equal(boot.start, null);
    }
    assert.equal(status.code, 0);
    assert.match(status.output, /^service=running restarts=2 policy=unless-stopped$/m);
    assert.equal(status.marker, "preserved");
    assert.equal(status.container, id);
    assert.equal(status.image, image);
    assert.deepEqual(status.reads, ["info", "block"]);
  }
  t.diagnostic("Simulated unit dependencies and actual generated guards. Held " + oldDigest + ", corrected " + digest);
});

for (const [scenario, observation, goodReads] of [
  ["restartFirst", "first service=running restarts=1 policy=no", 0],
  ["earlyFirst", "first service=running restarts=0 policy=unless-stopped", 0],
  ["restarting", "first service=restarting restarts=0 policy=no", 0],
  ["warmRestart", "first service=running restarts=1 policy=no", 0],
  ["retryRestart", "retry service=running restarts=1 policy=no", 0],
  ["restartQuiet", "quiet service=running restarts=1 policy=no", 1],
  ["earlyQuiet", "quiet service=running restarts=0 policy=unless-stopped", 1],
  ["restartArmed", "armed service=running restarts=1 policy=unless-stopped", 2],
  ["lostPolicy", "armed service=running restarts=0 policy=no", 2],
  ["cleanup", "armed service=running restarts=1 policy=unless-stopped", 2],
] as const) {
  test("initial qualification rejects " + scenario, options, (t) => {
    const [r] = simulate(scenario);
    const armed = goodReads === 2;
    const retry = scenario === "retryRestart";
    const failedCleanup = scenario === "cleanup";
    assert.ok(r.observations.includes(observation), r.observations.join(", "));
    t.diagnostic(scenario + " " + JSON.stringify({ observed: r.observations, reads: r.reads,
      exit: r.code, policy: r.policy, stop: r.calls.includes(stop), marker: r.marker }));
    refused(r, armed ? "persistence" : "health", failedCleanup ? "unless-stopped" : "no");
    assert.equal(r.observations.at(-1), observation);
    assert.equal(r.calls.filter(c => c === "sleep 5").length, retry ? 2 : 1);
    assert.equal(r.calls.filter(c => c === probe).length, goodReads + Number(retry));
    assert.deepEqual(r.reads, Array(goodReads).fill(["info", "block"]).flat());
    assert.equal(r.errors.includes("RPC not listening at sample 1."), retry);
    assert.deepEqual(r.calls.filter(c => c.startsWith("docker update ")), armed ? [restart, disarm] : [disarm]);
    assert.deepEqual(r.calls.slice(-2), [disarm, stop]);
    assert.equal(r.errors.includes("Check restart policy manually."), failedCleanup);
    assert.equal(r.errors.includes("Stop unconfirmed. Isolate VM."), failedCleanup);
    assert.equal(r.marker, "sentinel");
    assert.equal(r.container, id);
  });
}
