// A change of the registration service can break off at any request, because the
// program was killed or the computer went off. Ways in which that could go wrong:
// - the key stays bound although closing says that it finished;
// - closing refuses for good, because Alchemy holds an unfinished state;
// - closing puts the key into the service again;
// - a break during the repair cannot be continued;
// - the service cannot be opened again afterwards.
// Alchemy, its encrypted state and our checks are real. Cloudflare is simulated.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hostedCommunityPackage, writeHostedCommunityPackage } from "../harness/managed-package.ts";
import { ownedManagedPackageDependencies } from "../harness/managed-install-dependencies.ts";
import { hashText, publicId } from "../packages/community/common.ts";
import { directoryV3Build } from "../packages/community/web2-directory.ts";

const child = fileURLToPath(new URL("./fixtures/enrollment-alchemy-child.ts", import.meta.url));
const address = (digit: string) => ("0x" + digit.repeat(40)) as `0x${string}`;
type State = { versionId: string; armed: boolean; interrupted?: string };

test("closing goes on after a change that broke off at any request", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "enrollment-break-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const key = generatePrivateKey(), prefix = "pirate-hosted-local-fixture", planId = publicId();
  const pkg = await hostedCommunityPackage({
    identity: { prefix, packageProfile: "hosted-enrollment", planId, state: { store: "pirate-encrypted-local", stack: prefix } },
    rpcUrl: "https://rpc.example/", configurationGateway: "https://gateway.example/ipfs/",
    policy: { schema: "pirate.hosted-enrollment-policy/1", pilotId: "fixture", serviceOrigin: `https://${prefix}.fixture.workers.dev`,
      deployment: { schema: "pirate.web2-directory/3", chainId: 6343, directory: address("1"),
        directoryCodeHash: directoryV3Build.runtimeCodeHash, directoryAbiSha256: directoryV3Build.abiSha256,
        sourceCommit: "c6c98cbce4fbc23f4d18a6209f84d2429822bdf4", deploymentBlock: 1n },
      registrar: privateKeyToAccount(key).address.toLowerCase() as `0x${string}`, funder: address("3"), registrarRevision: "1",
      noticeSha256: hashText("notice"), inviteMaxSeconds: 3600, challengeSeconds: 1800, maxSafeBlockAgeSeconds: 300,
      broadcastRetrySeconds: 10, maxBroadcastAttempts: 1, registrationGas: "1500000", topupGas: "50000", maxFeePerGas: "2000000000",
      maxPriorityFeePerGas: "1000000000", extraFeeCeiling: "0", extraFeeField: "none", globalCeiling: "1000000000000000000",
      communityCeiling: "500000000000000000", recipientCeiling: "500000000000000000", controllerInitialWei: "0", publisherInitialWei: "0" },
  }, await ownedManagedPackageDependencies());
  const closed = join(root, "closed"), state = publicId();
  await writeHostedCommunityPackage(closed, pkg);
  await writeFile(join(closed, "cloud.json"), JSON.stringify({ version: 0, bindings: [], tags: [], log: [] }));
  const target = { accountId: "a".repeat(32), workerId: "b".repeat(32), databaseId: "11111111-1111-4111-8111-111111111111",
    projectId: "project", registrarReference: "FIXTURE", prefix, planId, packageDigest: pkg.profileHash };

  // One process for each change, as in setup. Returns the states before and after.
  async function change(folder: string, action: "create" | "arm" | "disarm", cut?: string): Promise<State[]> {
    const file = join(folder, "cloud.json");
    const input = JSON.stringify({ directory: join(folder, "deployment"), file, target, state, key, cut });
    const running = spawn(process.execPath, [child, action, input], { stdio: ["ignore", "ignore", "pipe"] });
    let text = "";
    running.stderr.on("data", part => { text += part; });
    const code = await new Promise(done => running.on("close", done));
    assert.equal(code, cut ? 9 : 0, action + " " + cut + " " + text.slice(-2000));
    return cut || action === "create" ? [] : JSON.parse(await readFile(file + ".states", "utf8"));
  }
  const cloud = async (folder: string) => {
    const { bindings, log } = JSON.parse(await readFile(join(folder, "cloud.json"), "utf8"));
    const names = bindings.map((row: { name: string }) => row.name);
    return { log: log as string[], key: names.includes("HOSTED_REGISTRAR_PRIVATE_KEY"), until: names.includes("HOSTED_REGISTRAR_UNTIL") };
  };
  await change(closed, "create");
  const open = join(root, "open");
  await cp(closed, open, { recursive: true, verbatimSymlinks: true });
  assert.deepEqual((await change(open, "arm")).map(row => row.armed), [false, true]);

  const repair = ["upload with worthless value", "upload", "delete"];
  const cases = [
    // Opening. Before the upload the service has no key. After it, Alchemy has no record of the key.
    { from: closed, action: "arm", cuts: ["before-upload"], left: { key: false, until: false } },
    { from: closed, action: "arm", cuts: ["after-upload"], left: { key: true, until: true } },
    // Closing. The upload removes the end time, and a separate request the key.
    { from: open, action: "disarm", cuts: ["before-upload"], left: { key: true, until: true } },
    { from: open, action: "disarm", cuts: ["before-delete"], left: { key: true, until: false } },
    { from: open, action: "disarm", cuts: ["after-delete"], left: { key: false, until: false } },
    // The repair breaks off too: at its first change, and between its two changes.
    { from: closed, action: "arm", cuts: ["after-upload", "after-upload"], left: { key: true, until: true } },
    { from: closed, action: "arm", cuts: ["after-upload", "before-delete"], left: { key: true, until: false } },
  ] as const;
  // Three at a time. Each is a process that loads Alchemy.
  const waiting = [...cases.entries()];
  await Promise.all(Array.from({ length: 3 }, async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const [number, { from, action, cuts, left }] = next, name = number + " " + action + " " + cuts.join(", ");
      const folder = join(root, "case-" + number);
      await cp(from, folder, { recursive: true, verbatimSymlinks: true });
      for (const [n, cut] of cuts.entries()) await change(folder, n ? "disarm" : action, cut);
      const { log, ...found } = await cloud(folder);
      assert.deepEqual(found, left, name);
      const states = await change(folder, "disarm");
      assert.equal(states[0]!.interrupted, "broken", name);
      assert.deepEqual({ ...states.at(-1), versionId: "" }, { versionId: "", armed: false }, name);
      const after = await cloud(folder);
      assert.deepEqual({ key: after.key, until: after.until }, { key: false, until: false }, name);
      assert.deepEqual(after.log.slice(log.length), repair, name);
      assert.deepEqual((await change(folder, "arm")).map(row => row.armed), [false, true], name);
    }
  }));
});
