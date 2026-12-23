import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { bytes32, exact, hashJson, insist, object } from "../packages/community/common.ts";
import { createJSON, hash, rawDigest } from "../deploy/linux/backend-state.ts";
import { readPrivateBytes, readPrivateJSON } from "../deploy/linux/installed-records.ts";
import type { RoleLocation, RoleStore } from "./create-install-roles.ts";
import type { Look } from "./launch-break-approvals.ts";
import type { Step } from "./launch-break-journal.ts";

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
  host(plan: BreakPlan, action: "approved" | "registration" | "records" | "stage" | "receipt" | "before-approval" | "activation",
    data?: { receiver: Row; packet: Row }): Promise<Row>;
  wait(ms: number): Promise<void>;
  notice(message: string): void;
  paste(plan: BreakPlan, values: Record<string, string>, digest: string): void;
  release(plan: BreakPlan): Promise<string>;
  activation(config: Row, packet: Row, sealDigest: string): Promise<void>;
  registration(input: Row, trust: Row): unknown;
  hostPlan(signed: Row, trust: Row): Row;
  packet(record: Row, trust: Row, site: string): Row;
  package(plan: BreakPlan, directory: string, expected: Row, profileHash: string): Promise<Row>;
  /** With `replace`, for the operator's own login only. */
  approvals(plan: BreakPlan): Promise<RoleStore & { replace(at: RoleLocation, value: string): Promise<void> }>;
  /** Looks for a signing key that a killed run left in memory, and removes it. */
  leftKey(): Promise<"none" | "removed" | "in-use" | "unknown">;
  /** Starts the process that closes registration if this program ends. */
  guard(request: string, review: string, closeAtMs: number, log: string): void;
}

/** Infisical names a profile after the account's address, so any text will do.
 * The commands that get the profile in their environment have the same limits. */
const loginProfile = (name: string) => name.trim() === name && name.length <= 512;

export function parsePlan(v: Row) {
  exact(v, ["schema", "pins", "site", "name", "prefix", "review", "admin", "state", "admission", "period",
    "publishingOrigin", "rpcOrigin", "projectId", "automationProject", "accountId", "cloudTokenId", "bootstrapTokenId",
    "clientId", "operatorProfile"]);
  const p = v as unknown as BreakPlan;
  insist(p.schema === "pirate.launch-break/1" && Object.entries(v).every(([k, x]) =>
    k === "pins" || typeof x === "string" && x.length && !/[\x00-\x1f]/.test(x)), "break_invalid");
  exact(object(p.pins), [...sources]);
  for (const key of sources) {
    const pin = p.pins[key];
    exact(object(pin), ["path", "sha256"]);
    insist(pin.path.startsWith("/") && rawDigest(pin.sha256), "break_pin_required");
  }
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  insist(/^[a-z0-9][a-z0-9-]{0,46}$/.test(p.site) && !p.site.endsWith("-") && !p.site.endsWith("-publish") &&
    /^pirate-[a-z0-9-]{1,48}$/.test(p.prefix) && !p.prefix.endsWith("-") &&
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(p.admin) && /^(?:\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)+$/.test(p.state) &&
    uuid.test(p.projectId) && uuid.test(p.automationProject) && p.projectId !== p.automationProject &&
    [p.accountId, p.cloudTokenId, p.bootstrapTokenId].every(id => /^[a-f0-9]{32}$/.test(id)) &&
    p.cloudTokenId !== p.bootstrapTokenId && /^[a-zA-Z0-9_-]{1,128}$/.test(p.clientId) && loginProfile(p.operatorProfile) &&
    p.period.length <= 64 && p.admission.length <= 200 &&
    [p.rpcOrigin, p.publishingOrigin].every(url => url.startsWith("https://") && new URL(url).origin === url) &&
    new URL(p.publishingOrigin).hostname.startsWith(p.prefix + "."), "break_target_invalid");
  bytes32(p.review);
  return p;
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
export const fresh = () => randomBytes(16).toString("hex");
export function check(value: unknown): asserts value {
  insist(Boolean(value), "break_unconfirmed");
}

export interface Context {
  look: Look;
  plan: BreakPlan; io: Ports; step: Step; dir: string; path(name: string): string;
  source(key: Source): Promise<Row>; community: string;
  /** Settles when the registration service is closed. Starts the closing once. */
  close(): Promise<void>;
}
