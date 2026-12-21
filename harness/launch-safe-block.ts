// Safe-block age before an owner invitation. Public reads only.
// The unattended prompt follows the staging freshness policy. Runtime checks still apply.
import { setTimeout as delay } from "node:timers/promises";
import type { PublicClient } from "viem";
import { megaethReadClient } from "../packages/community/chain.ts";
import { CommunityError, insist } from "../packages/community/common.ts";
import { stagingEnrollment } from "./staging-enrollment.ts";
import { options, report } from "./launch-cli.ts";

/** Connect needs an age below this. */
export const CONNECT_BELOW_SECONDS = 150;
/** Later prompts need an age of this or less. */
export const PROMPT_MAX_SECONDS = stagingEnrollment.maxSafeBlockAgeSeconds;
const POLL_MS = 5_000;

export interface SafeBlockPorts {
  client: PublicClient;
  /** Milliseconds. */
  now(): number;
  pause(): Promise<void>;
  line(text: string): void;
}
interface SafeBlock { number: bigint; timestamp: number; age: number; time: string }

async function read<T>(action: () => Promise<T>) {
  try { return await action(); } catch { throw new CommunityError("safe_read_failed", 503); }
}

async function requireChain({ client }: SafeBlockPorts) {
  insist(await read(() => client.getChainId()) === 6343, "chain_mismatch", 409);
}

async function readHead({ client, now }: SafeBlockPorts, blockTag: "safe" | "latest" = "safe"): Promise<SafeBlock> {
  const block = await read(() => client.getBlock({ blockTag }));
  // Take the time after the reply, so a slow reply makes the block older.
  const at = now(), timestamp = Number(block.timestamp), age = Math.floor(at / 1000) - timestamp;
  insist(typeof block.number === "bigint" && Number.isSafeInteger(age), "safe_read_failed", 503);
  insist(age >= 0, "safe_clock_invalid", 409);
  return { number: block.number, timestamp, age, time: new Date(at).toISOString() };
}

function show(ports: SafeBlockPorts, label: string, block: SafeBlock, validSeconds?: number) {
  const before = validSeconds === undefined ? ""
    : ` invite_before ${new Date((block.timestamp + validSeconds) * 1000).toISOString()}`;
  const tag = label.startsWith("setup_") ? "latest" : "safe";
  ports.line(`${label} ${tag}_block ${block.number} age ${block.age} time ${block.time}${before}`);
}

/** Wait for a safe block newer than the current one, then read it again. */
export async function waitForConnect(ports: SafeBlockPorts) {
  await requireChain(ports);
  let seen = await readHead(ports);
  show(ports, "waiting_for_new_block", seen);
  for (;;) {
    await ports.pause();
    if ((await readHead(ports)).number <= seen.number) continue;
    await requireChain(ports);
    const again = await readHead(ports);
    if (again.number > seen.number && again.age < CONNECT_BELOW_SECONDS) {
      show(ports, "connect_allowed", again, CONNECT_BELOW_SECONDS);
      return;
    }
    show(ports, "connect_held", again);
    if (again.number > seen.number) seen = again;
  }
}

/** One read immediately before a later approval or the sign-in. */
export async function checkPrompt(ports: SafeBlockPorts, setup = false) {
  await requireChain(ports);
  const block = await readHead(ports, setup ? "latest" : "safe");
  const allowed = block.age <= PROMPT_MAX_SECONDS;
  if (allowed) show(ports, setup ? "setup_allowed" : "prompt_allowed", block, PROMPT_MAX_SECONDS + 1);
  else show(ports, setup ? "setup_held" : "prompt_held", block);
  return allowed;
}

// A fresh staging login needs no time for a human prompt. Repeat only the
// read on a stale block. Never replay an approval or a transaction here.
export async function waitForStaging(ports: SafeBlockPorts) {
  while (!await checkPrompt(ports)) await ports.pause();
}

function endpoint(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { throw new CommunityError("safe_rpc_invalid"); }
  insist((url.protocol === "https:" || url.protocol === "http:" && url.hostname === "127.0.0.1") &&
    !url.username && !url.password && !url.search && !url.hash, "safe_rpc_invalid");
  return url.href;
}

if (import.meta.main) await report(async () => {
  const [command, ...rest] = process.argv.slice(2);
  insist(command === "setup" || command === "connect" || command === "prompt" || command === "staging", "launch_arguments_invalid");
  const { rpc } = options(rest, ["rpc"]);
  const ports: SafeBlockPorts = {
    client: megaethReadClient(undefined, endpoint(rpc)),
    now: Date.now,
    pause: () => delay(POLL_MS),
    line: (text) => { process.stdout.write(text + "\n"); },
  };
  if (command === "connect") await waitForConnect(ports);
  else if (command === "staging") await waitForStaging(ports);
  else if (!await checkPrompt(ports, command === "setup")) process.exitCode = 2;
});
