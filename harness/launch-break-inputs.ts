import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { bytes32, exact, hashJson, insist, object } from "../packages/community/common.ts";
import { createJSON, hash, rawDigest } from "../deploy/linux/backend-state.ts";
import { readPrivateBytes, readPrivateJSON } from "../deploy/linux/installed-records.ts";
import type { ApprovalStore } from "./launch-break-approvals.ts";
import type { Look } from "./launch-break-approvals.ts";
import type { Step } from "./launch-break-journal.ts";
import { pinnedJSON } from "./launch-cli.ts";

export const sources = ["request", "policy", "rolePlan", "identities", "serviceTrust", "inputsTrust",
  "credential", "services", "binding", "values", "terms", "others", "catalog", "tools", "release", "workers"] as const;
export type Source = typeof sources[number];
type Row = Record<string, unknown>;
export interface BreakPlan {
  schema: string;
  pins: Record<Source, { path: string; sha256: string }>;
  site: string; name: string; prefix: string; review: string; admin: string; state: string;
  admission: string; period: string; publishingOrigin: string; rpcOrigin: string;
  projectId: string; automationProject: string; accountId: string; cloudTokenId: string; bootstrapTokenId: string;
  clientId: string; operatorProfile: string;
}
export interface Ports {
  command(name: string, args: string[], capture?: BreakPlan): Promise<Row>;
  /** Plans a registration in a process that keeps its login and its lock. `arm`
   * opens it there, and `drop` ends the process without opening. */
  opening(request: string): { planned: Promise<Row>; arm(review: string): Promise<Row>; drop(): void };
  host(plan: BreakPlan, action: "approved" | "registration" | "records" | "stage" | "receipt" | "before-approval" | "activation",
    data?: { receiver: Row; packet: Row }): Promise<Row>;
  wait(ms: number): Promise<void>;
  notice(message: string): void;
  paste(plan: BreakPlan, values: Record<string, string>, digest: string): void;
  release(plan: BreakPlan): Promise<string>;
  /** Refuses a registrar's package that `disarm` would refuse. Reads files only. */
  registrar(directory: string, digest: string): Promise<void>;
  activation(config: Row, packet: Row, sealDigest: string): Promise<void>;
  registration(input: Row, trust: Row): unknown;
  hostPlan(signed: Row, trust: Row): Row;
  packet(record: Row, trust: Row, site: string): Row;
  package(plan: BreakPlan, directory: string, expected: Row, profileHash: string): Promise<Row>;
  /** `writer` and `replace` are for the operator's own login only. */
  approvals(plan: BreakPlan): Promise<ApprovalStore>;
  /** Looks for a signing key that a killed run left in memory, and removes it. */
  leftKey(): Promise<"none" | "removed" | "in-use" | "unknown">;
  /** Starts the process that closes registration if this program ends. */
  guard(request: string, review: string, closeAtMs: number, log: string): void;
}

/** A setting or a file that is not as it must be. Never the value itself. */
export interface Problem { what: string; reason: string }
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/, identifier = /^[a-f0-9]{32}$/;
const bareOrigin = (value: string) => value.startsWith("https://") && URL.parse(value)?.origin === value;
const originReason = "must be an https address without a path or a slash at the end";
type Rule = [(value: string, all: Row) => boolean, string];
const rules: Record<string, Rule> = {
  site: [v => /^[a-z0-9][a-z0-9-]{0,46}$/.test(v) && !v.endsWith("-") && !v.endsWith("-publish"),
    "must be the installation ID: at most 47 small letters, digits and hyphens, not ending in a hyphen or -publish"],
  name: [() => true, ""],
  prefix: [v => /^pirate-[a-z0-9-]{1,48}$/.test(v) && !v.endsWith("-"),
    "must start with pirate- and go on with at most 48 small letters, digits and hyphens"],
  review: [v => /^0x[0-9a-f]{64}$/.test(v), "must be 0x and 64 hex digits"],
  admin: [v => /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(v), "must be an SSH alias of letters, digits, dots, hyphens and underscores"],
  state: [v => /^(?:\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)+$/.test(v), "must be an absolute path without .. or a slash at the end"],
  admission: [v => v.length <= 200, "must have at most 200 characters"],
  period: [v => v.length <= 64, "must have at most 64 characters"],
  publishingOrigin: [(v, all) => bareOrigin(v) && new URL(v).hostname.startsWith(all.prefix + "."), originReason + ", and its host must start with the prefix"],
  rpcOrigin: [bareOrigin, originReason],
  projectId: [v => uuid.test(v), "must be the ID of an Infisical project"],
  automationProject: [(v, all) => uuid.test(v) && v !== all.projectId, "must be the ID of an Infisical project other than projectId"],
  accountId: [v => identifier.test(v), "must be the 32 hex digits of the Cloudflare account ID"],
  cloudTokenId: [v => identifier.test(v), "must be the 32 hex digits of the token's ID, not the token"],
  bootstrapTokenId: [(v, all) => identifier.test(v) && v !== all.cloudTokenId,
    "must be the 32 hex digits of the token's ID, not the token, and differ from cloudTokenId"],
  clientId: [v => /^[a-zA-Z0-9_-]{1,128}$/.test(v), "must be the client ID of the machine identity"],
  // Infisical names a profile after the account's address, so any text will do.
  // The commands that get it in their environment have the same limits.
  operatorProfile: [v => v.trim() === v && v.length <= 512, "must not start or end with a space, and has at most 512 characters"],
};
export const planFields = Object.keys(rules);
export function planProblems(v: Row, fields = planFields): Problem[] {
  return fields.flatMap(what => {
    const value = v[what], [valid, reason] = rules[what]!;
    if (value === undefined) return [{ what, reason: "is missing" }];
    if (typeof value !== "string" || !value || /[\x00-\x1f]/.test(value)) return [{ what, reason: "must be text on one line, and not empty" }];
    return valid(value, v) ? [] : [{ what, reason }];
  });
}
export function pinProblems(pins: Row, keys: readonly string[]): Problem[] {
  return keys.flatMap(key => {
    const what = "pins." + key, pin = pins[key] as Row | undefined;
    if (pin === undefined) return [{ what, reason: "is missing" }];
    if (!pin || typeof pin !== "object" || Object.keys(pin).sort().join() !== "path,sha256") return [{ what, reason: "must have path and sha256, and nothing else" }];
    if (typeof pin.path !== "string" || !pin.path.startsWith("/")) return [{ what, reason: "path must be absolute" }];
    return typeof pin.sha256 === "string" && rawDigest(pin.sha256) ? [] : [{ what, reason: "sha256 must be 64 hex digits without 0x" }];
  });
}

export function parsePlan(v: Row) {
  exact(v, ["schema", "pins", ...planFields]);
  insist(v.schema === "pirate.launch-break/1", "break_invalid");
  exact(object(v.pins), [...sources]);
  insist(!pinProblems(object(v.pins), sources).length, "break_pin_required");
  insist(!planProblems(v).length, "break_target_invalid");
  bytes32(v.review);
  return v as unknown as BreakPlan;
}

/** Repaired tools that go on with a handoff which other tools began. One reviewed
 * file names them. The plan and all its pins stay in force. The journal takes the
 * file once, after the package is done, and from then on accepts no other tools. */
export async function readSuccessor(file: string, sha256: string, plan: string) {
  const row = await pinnedJSON(file, sha256);
  exact(row, ["schema", "plan", "listSha256"]);
  const { schema, listSha256 } = row;
  insist(schema === "pirate.launch-break-successor/1" && typeof listSha256 === "string" && rawDigest(listSha256),
    "break_successor_invalid");
  insist(row.plan === plan, "break_successor_for_another_plan", 409);
  return { listSha256, digest: hashJson(row).slice(2) };
}

export const read = async (path: string) => object(await readPrivateJSON(path, 16 * 1024 ** 2));
export const sha = async (path: string) => hash(await readPrivateBytes(path, 16 * 1024 ** 2));
export const evidence = (...files: string[]) => async () => hash((await Promise.all(files.map(sha))).join(":"));
export async function remember(dir: string, name: string, data: unknown) {
  try { await createJSON(dir, name, data); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    check(hashJson(await read(join(dir, name + ".json"))) === hashJson(data));
  }
}
/** One line for each finished part, so that a later run can be compared. */
export async function timed<T>(dir: string, name: string, run: () => Promise<T>): Promise<T> {
  const startedAtMs = Date.now(), start = performance.now();
  let ok = false;
  try {
    const result = await run();
    ok = true;
    return result;
  } finally {
    await appendFile(join(dir, "timing.jsonl"),
      JSON.stringify({ name, startedAtMs, ms: Math.round(performance.now() - start), ok }) + "\n", { mode: 0o600 });
  }
}
/** How long to wait before looking again for what the owner does. The owner is
 * usually there: every second for ten minutes, and then every three. */
export function looks() {
  const began = performance.now();
  return () => performance.now() - began < 600_000 ? 1000 : 3000;
}
export const fresh = () => randomBytes(16).toString("hex");
export function check(value: unknown): asserts value {
  insist(Boolean(value), "break_unconfirmed");
}

export interface Context {
  look: Look;
  plan: BreakPlan; io: Ports; step: Step; dir: string; path(name: string): string;
  source(key: Source): Promise<Row>; community: string;
  /** The digest of the list of reviewed successor tools, when they run. */
  successorList?: string;
  /** Settles when the registration service is closed. Starts the closing once. */
  close(): Promise<void>;
}
