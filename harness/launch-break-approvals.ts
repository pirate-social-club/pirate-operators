import { readdir, lstat } from "node:fs/promises";
import { join } from "node:path";
import { exact, hashJson, object } from "../packages/community/common.ts";
import { createJSON, hash, rawDigest } from "../deploy/linux/backend-state.ts";
import type { RoleLocation, RoleStore, PostOnce } from "./create-install-roles.ts";
import { check, evidence, read, remember } from "./launch-break-inputs.ts";
import type { Step } from "./launch-break-journal.ts";
import { pinnedJSON } from "./launch-cli.ts";
import { LoginRefused } from "./launch-login.ts";
import { every } from "./managed-install-host.ts";

const hour = 3600000;
const operations = ["recover", "init", "seal", "attach", "health"];
export const machinePolicy = (prefix: string) => ({
  secretPath: "/services/" + prefix + "/automation",
  names: operations.map(key => "MANAGED_ACCESS_APPROVAL_" + key.toUpperCase()),
  lifetimeMs: 3 * hour, finishLifetimeMs: 24 * hour,
});
type Row = Record<string, unknown>;
export type Look = { lookedAtMs: number; canCreate: boolean };
export function freshLook(look: Look, deploy = false, now = Date.now()) {
  check(look.lookedAtMs <= now && now - look.lookedAtMs <= (deploy ? 22 : 24) * hour);
}

export function validateLook(row: Row, pin: string, number: number, previous: string | null, after: number): Look {
  exact(row, ["schema", "pin", "number", "previous", "lookedAtMs", "machine", "canCreate", "role"]);
  check(row.schema === "pirate.launch-rights/1" && row.pin === pin && row.number === number &&
    row.previous === previous && row.role === "administrator" && typeof row.canCreate === "boolean" &&
    typeof row.lookedAtMs === "number" && Number.isSafeInteger(row.lookedAtMs) && row.lookedAtMs > after &&
    row.lookedAtMs <= Date.now());
  check(hashJson(row.machine) === hashJson({ roles: ["read-this-folder"], groupRoles: [],
    additionalPrivileges: [], folderGrants: [], temporary: [] }));
  return { lookedAtMs: row.lookedAtMs, canCreate: row.canCreate };
}

// Append independently pinned observations under the same exclusive lock.
// They cannot alter the plan, complete a step or reset an uncertain result.
export async function recordLook(dir: string, pin: string, file: string, digest: string) {
  const row = await pinnedJSON(file, digest);
  const entries = (await readdir(dir)).filter(name => /^look-\d+\.json$/.test(name));
  let previous: string | null = null, after = 0;
  for (let i = 1; i <= entries.length; i++) {
    const item = await read(join(dir, "look-" + i + ".json"));
    check(typeof item.digest === "string" && rawDigest(item.digest));
    const saved = object(item.row);
    const look = validateLook(saved, pin, i, previous, after);
    check(item.checksum === hashJson({ row: saved, digest: item.digest }));
    previous = item.digest;
    after = look.lookedAtMs;
    if (i === entries.length && previous === digest) {
      check(hashJson(saved) === hashJson(row));
      return look;
    }
  }
  const look = validateLook(row, pin, entries.length + 1, previous, after);
  await remember(dir, "look-" + row.number, { row, digest, checksum: hashJson({ row, digest }) });
  return look;
}

export class Denied extends Error {}
/** Infisical keeps the new value until an administrator approves it there. */
export class Held extends Error {}
export const recognizeDenial = (send: PostOnce): PostOnce => async (...args) => {
  const response = await send(...args);
  if (response.status === 401) throw new LoginRefused();
  if (response.status === 403) throw new Denied();
  if (response.status === 200) {
    let reply: unknown;
    try { reply = JSON.parse(response.body); } catch { /* The caller refuses it. */ }
    if (reply && typeof reply === "object" && "approval" in reply) throw new Held();
  }
  return response;
};
/** `writer` logs in as the operator. Nothing is sent before its `create`. */
export type ApprovalStore = Pick<RoleStore, "has" | "read"> & {
  writer(): Promise<Pick<RoleStore, "create">>; replace(at: RoleLocation, value: string): Promise<void>;
};
type Group = "recover" | "initial" | "finish";
type Request = {
  dir: string; step: Step; group: Group; recovered?: boolean; access: Look;
  target: { accountId: string; prefix: string; profileHash: string; packageDir: string; bindingDigest: string };
  projectId: string; cloudTokenId: string; commitment: string;
  store(): Promise<ApprovalStore>; wait(ms: number): Promise<void>;
  paste(values: Record<string, string>, digest: string): void;
};

export async function ensureApprovals(req: Request) {
  const { dir, group, step, access, target, projectId, cloudTokenId, commitment, store } = req;
  const policy = machinePolicy(target.prefix);
  exact(object(target), ["accountId", "prefix", "profileHash", "packageDir", "bindingDigest"]);
  const lifetime = group === "finish" ? policy.finishLifetimeMs : policy.lifetimeMs;
  const keys = group === "recover" ? [0] : group === "initial" ? [1, 2] : [3, 4];
  const at = (i: number) => ({ secretPath: policy.secretPath, secretName: policy.names[i]! });
  const start = "approval-window-" + group, file = join(dir, start + ".json");
  await step(start, "repeat", async () => {
    const session = await store();
    const absent = group === "finish" ? keys : req.recovered ? [1, 2, 3, 4] : [0, 1, 2, 3, 4];
    for (const saved of await every(absent.map(i => session.has(at(i))))) check(!saved);
    if (!(await readdir(dir)).includes(start + ".json")) await createJSON(dir, start, { stamp: Date.now() });
  }, evidence(file), async () => freshLook(access));
  // An approval ends, so that it is not left valid for good. That must not end
  // the setup: a later start gets a new window for the same operation, target
  // and token, and the saved approval gets its new end time.
  const stamps = [Number((await read(file)).stamp)];
  const windows = (await readdir(dir)).filter(name => name.startsWith(start + "-"));
  while (windows.includes(start + "-" + (stamps.length + 1) + ".json"))
    stamps.push(Number((await read(join(dir, start + "-" + (stamps.length + 1) + ".json"))).stamp));
  const guard = async () => {
    const last = stamps.at(-1)!, now = Date.now();
    check(Number.isSafeInteger(last) && last <= now);
    if (last + lifetime - now >= 960000) return;
    await createJSON(dir, start + "-" + (stamps.length + 1), { stamp: now });
    stamps.push(now);
  };
  const value = (i: number, stamp = stamps.at(-1)!) => JSON.stringify({
    scope: "existing-only", commitment, targetDigest: hashJson({ ...target, operation: operations[i] }),
    projectId, cloudTokenId, validUntilMs: stamp + lifetime,
  });
  const known = (i: number) => stamps.map(stamp => value(i, stamp));
  const recorded = (i: number, digest: unknown) => known(i).some(text => hash(text) === digest);
  type Saved = Awaited<ReturnType<RoleStore["read"]>>;
  /** Only a new window changes a value, so before one the version is the first. */
  const ours = (i: number, row: Saved) => check(known(i).includes(row.value) && (row.version === 1 || stamps.length > 1));
  const outcome = (i: number) => join(dir, "approval-" + operations[i] + ".json");
  const exists = (name: string) => lstat(name).catch(e => { if (e.code !== "ENOENT") throw e; return null; });
  async function write(i: number, session: ApprovalStore, login: () => ReturnType<ApprovalStore["writer"]>) {
    if (await exists(outcome(i))) return check(recorded(i, (await read(outcome(i))).valueHash));
    const sent = "sent-approval-" + operations[i], refused = "denied-" + operations[i], held = "held-" + operations[i];
    let manual = false;
    if (await exists(join(dir, refused + ".json"))) {
      check(recorded(i, (await read(join(dir, refused + ".json"))).valueHash) && !await session.has(at(i)));
      manual = true;
    } else if (await session.has(at(i))) {
      // Saved, but the reply was lost. A value that this program never sent is refused.
      check(await exists(join(dir, sent + ".json")));
      ours(i, await session.read(at(i)));
    } else {
      // Not there, also when it was sent before: the login or the connection
      // failed. Infisical refuses a second value under one name, so sending
      // again is safe. A held one only waits for the administrator.
      check(!await exists(join(dir, held + ".json")));
      freshLook(access);
      if (access.canCreate) {
        const writer = await login();
        if (!await exists(join(dir, sent + ".json"))) await createJSON(dir, sent, { valueHash: hash(value(i)) });
        try { await writer.create(at(i), value(i)); }
        catch (error) {
          if (error instanceof Held) await createJSON(dir, held, { valueHash: hash(value(i)) });
          if (!(error instanceof Denied)) throw error;
          await createJSON(dir, refused, { valueHash: hash(value(i)) });
          check(!await session.has(at(i)));
          manual = true;
        }
        if (!manual) ours(i, await session.read(at(i)));
      } else manual = true;
    }
    await remember(dir, "approval-" + operations[i], { manual, valueHash: hash(value(i)) });
  }
  await step("approval-write-" + group, "recover", async () => {
    const session = await store();
    await guard();
    let writer: ReturnType<ApprovalStore["writer"]> | undefined;
    const login = () => writer ??= session.writer();
    // Both at the same time. Neither is left running when the other one fails.
    for (const result of await Promise.allSettled(keys.map(i => write(i, session, login))))
      if (result.status === "rejected") throw result.reason;
  }, evidence(...keys.map(outcome)), async () => {
    await guard();
    freshLook(access);
  });
  const pending: number[] = [];
  for (const i of keys) {
    const result = await read(outcome(i));
    check(recorded(i, result.valueHash));
    if (result.manual === true) pending.push(i);
  }
  /** Waits until every approval of the group is saved with the current window. */
  async function settle() {
    let shown = "", failures = 0;
    const tried = new Set<string>();
    let session: ApprovalStore | undefined;
    for (;;) {
      await guard();
      const block: Record<string, string> = {};
      let results: (Saved | null)[];
      try {
        const from = session ??= await store();
        results = await every(keys.map(async i => await from.has(at(i)) ? await from.read(at(i)) : null));
        failures = 0;
      } catch (error) {
        if (!shown || ++failures >= 10) throw error;
        session = undefined;
        await req.wait(15000);
        continue;
      }
      for (const [index, i] of keys.entries()) {
        const row = results[index], wanted = value(i);
        if (row) {
          ours(i, row);
          if (row.value === wanted) continue;
          // Writing the same value twice is harmless, so a lost reply is too.
          if (access.canCreate && !tried.has(wanted)) {
            tried.add(wanted);
            await session.replace(at(i), wanted).catch(() => {});
            if ((await session.read(at(i)).catch(() => null))?.value === wanted) continue;
          }
        } else {
          check(pending.includes(i));
          freshLook(access);
        }
        block[at(i).secretName] = wanted;
      }
      if (!Object.keys(block).length) return;
      const digest = hash(JSON.stringify(block));
      if (shown !== digest) {
        req.paste(block, digest);
        shown = digest;
      }
      await req.wait(15000);
    }
  }
  await step("approval-read-" + group, "repeat", settle, undefined, guard);
  /** One look for all operations that the next command does. */
  return async (...wanted: string[]) => {
    const asked = wanted.map(operation => operations.indexOf(operation));
    check(asked.length && asked.every(i => keys.includes(i)));
    await settle();
    const session = await store();
    const rows = await every(asked.map(i => session.read(at(i))));
    for (const [index, i] of asked.entries()) {
      const row = rows[index]!;
      ours(i, row);
      check(row.value === value(i));
    }
  };
}
