// Everything that a first site can choose, at once. Each feature composes by
// itself, so only the whole selection shows a check that one of them breaks.
// The services have the shape that an operator's own file has. Every value is invented.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hash } from "../../deploy/linux/backend-state.ts";
import { runHostCompose } from "../../deploy/linux/web2-host-compose-cli.ts";
import type { HostIdentities } from "../../deploy/linux/web2-host-keys.ts";
import { communityMigrations } from "../../harness/package-migrations.ts";
import { web2Publisher } from "./web2-first-song-chain.ts";
import { hostServicesFixture } from "./web2-host-setup.ts";

export const everyFeature = ["study", "karaoke", "dance", "live", "rewards", "telegram"];
/** Prizes and comments use one app, as on a real site. */
export const everyApp = "offline-song";
// One RPC for the chain and the prizes. A start refuses prizes over a host under .example.
const RPC = "https://rpc.example.com/rpc";
const MIGRATIONS = "apps/community-wizard/infra/migrations";

/** What a release with every feature applies to a new database. */
export async function everyMigration() {
  const names = communityMigrations(await readdir(MIGRATIONS), { rewards: true, ownerPublishing: true, v4: true,
    rewardClosure: true, media: true, dance: true, privateDance: true, studyGraderV5: true, liveSwarm: true,
    livePaid: true, quicknet: true, drawingSender: true });
  const { stdout } = await promisify(execFile)("/usr/bin/python3", ["-B", "deploy/linux/split-migrations.py",
    MIGRATIONS, JSON.stringify(names)], { maxBuffer: 64 * 1024 ** 2 });
  return JSON.parse(stdout) as { name: string; sha256: string; statements: string[] }[];
}

export async function everyService(communityId: Hex, controller: string) {
  const { live: _live, ...services } = await hostServicesFixture(communityId, everyFeature);
  const agreed = (text: string, publicityText: string) =>
    ({ version: "private-review-v2", text: text + " " + publicityText, publicityText, admission: "admitted" });
  return {
    ...services, controller, chainRpcUrl: RPC,
    funding: { publisherMinimumWei: "10000000000000000", drawingMinimumWei: "10000000000000000" },
    learning: { ...services.learning!, speechAdmission: { keyGeneration: "gen-1", dailyUnits: 400,
      websiteStudyReservedUnits: 130, telegramTrialUnits: 150, perAccountDailyUnits: 40 } },
    dance: { ...services.dance!, reviewerConsent: agreed("A person may look at your dance.", "Nobody else sees it.") },
    // The controller also draws and hosts.
    rewards: { ...services.rewards!, decimals: 6, operatorWallet: controller, veryAppId: everyApp,
      rpcUrl: RPC, group: { ...services.rewards!.group, prizeAtomic: "1000000" } },
    songEngagement: { requested: true, veryAppId: everyApp },
    live: { hostWallet: controller, gnosisRpcUrls: ["https://gnosis-a.example", "https://gnosis-b.example"] },
  };
}

/** Setup's own request, twice: a run that makes every key and a run that finds
 * them. Between the two the test chain's publisher replaces the new one, because
 * only its key can post on that chain. */
export async function everyIdentity(request: string) {
  const publisherKey: Hex = `0x${"11".repeat(32)}`, publisher = web2Publisher.address;
  assert.equal(privateKeyToAccount(publisherKey).address, publisher);
  const { record, inputs, roles } = JSON.parse(await readFile(request, "utf8")) as Record<string, string>;
  const { identities: made } = await runHostCompose("identities", request) as { identities: HostIdentities };
  await writeFile(join(inputs!, "publisher.hex"), publisherKey);
  await writeFile(join(roles!, "publisher.bin"), Buffer.from(publisherKey.slice(2), "hex"));
  await writeFile(join(record!, "identities.json"), JSON.stringify({ ...made,
    addresses: { ...made.addresses, publisher: publisher.toLowerCase() } }) + "\n");
  return runHostCompose("identities", request);
}
