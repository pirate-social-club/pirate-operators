import { readdir, lstat } from "node:fs/promises";
import { join } from "node:path";
import { exact, hashJson, object } from "../packages/community/common.ts";
import { createJSON, hash, rawDigest } from "../deploy/linux/backend-state.ts";
import type { RoleStore, PostOnce } from "./create-install-roles.ts";
import { check, evidence, read, remember } from "./launch-break-inputs.ts";
import type { Step } from "./launch-break-journal.ts";
import { pinnedJSON } from "./launch-cli.ts";

const hour = 3600000;
const operations = ["recover", "init", "seal", "attach", "health"];
export const machinePolicy = (prefix: string, projectId: string, cloudTokenId: string) => ({
  siteUrl: "https://app.infisical.com", projectId, environment: "staging", secretPath: "/services/" + prefix + "/automation",
  type: "shared", names: operations.map(key => "MANAGED_ACCESS_APPROVAL_" + key.toUpperCase()),
  scope: "existing-only", cloudTokenId, lifetimeMs: 3 * hour, finishLifetimeMs: 24 * hour,
  commitment: "hashJson(config)", targetDigest: "hashJson(accountId,prefix,profileHash,packageDir,bindingDigest,operation)",
});
export type Policy = ReturnType<typeof machinePolicy>;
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

export function checkWindow(stamp: number, now = Date.now(), lifetime = 3 * hour) {
  check(Number.isSafeInteger(stamp) && stamp <= now && stamp + lifetime - now >= 960000);
}
export class Denied extends Error {}
export const recognizeDenial = (send: PostOnce): PostOnce => async (...args) => {
  const response = await send(...args);
  if (response.status === 403) throw new Denied();
  return response;
};
type Group = "recover" | "initial" | "finish";
type Request = {
  dir: string; step: Step; group: Group; recovered?: boolean; policy: Policy; access: Look;
  target: { accountId: string; prefix: string; profileHash: string; packageDir: string; bindingDigest: string };
  projectId: string; cloudTokenId: string; commitment: string;
  store(): Promise<RoleStore>; wait(ms: number): Promise<void>;
  paste(values: Record<string, string>, digest: string): void;
};

export async function ensureApprovals(req: Request) {
  const { dir, group, step, policy, access, target, projectId, cloudTokenId, commitment, store } = req;
  check(hashJson(policy) === hashJson(machinePolicy(target.prefix, projectId, cloudTokenId)));
  exact(object(target), ["accountId", "prefix", "profileHash", "packageDir", "bindingDigest"]);
  const lifetime = group === "finish" ? policy.finishLifetimeMs : policy.lifetimeMs;
  const keys = group === "recover" ? [0] : group === "initial" ? [1, 2] : [3, 4];
  const at = (i: number) => ({ secretPath: policy.secretPath, secretName: policy.names[i]! });
  const start = "approval-window-" + group, file = join(dir, start + ".json");
  await step(start, "repeat", async () => {
    const session = await store();
    const absent = group === "finish" ? keys : req.recovered ? [1, 2, 3, 4] : [0, 1, 2, 3, 4];
    for (const i of absent) check(!await session.has(at(i)));
    if (!(await readdir(dir)).includes(start + ".json")) await createJSON(dir, start, { stamp: Date.now() });
  }, evidence(file), async () => freshLook(access));
  const stamp = Number((await read(file)).stamp);
  const guard = async () => checkWindow(stamp, Date.now(), lifetime);
  const value = (i: number) => JSON.stringify({
    scope: "existing-only", commitment, targetDigest: hashJson({ ...target, operation: operations[i] }),
    projectId, cloudTokenId, validUntilMs: stamp + lifetime,
  });
  async function verify(session: RoleStore, i: number) {
    const row = await session.read(at(i));
    check(row.version === 1 && row.value === value(i));
  }
  let manual = false;
  const pending: number[] = [];
  for (const i of keys) {
    const key = "approval-" + operations[i], outcome = join(dir, key + ".json");
    await step(key, "recover", async () => {
      const session = await store();
      const sent = "sent-" + operations[i];
      const exists = (name: string) => lstat(name).catch(e => { if (e.code !== "ENOENT") throw e; return null; });
      if (await exists(outcome)) {
        check((await read(outcome)).valueHash === hash(value(i)));
        return;
      }
      const refused = "denied-" + operations[i];
      if (await exists(join(dir, refused + ".json"))) {
        check((await read(join(dir, refused + ".json"))).valueHash === hash(value(i)) && !await session.has(at(i)));
        manual = true;
      } else if (await exists(join(dir, sent + ".json"))) {
        // A lost POST or a change held for approval never authorizes a paste.
        await verify(session, i);
      } else {
        check(!await session.has(at(i)));
        freshLook(access);
        if (!manual && access.canCreate) {
          await guard();
          await createJSON(dir, sent, { valueHash: hash(value(i)) });
          try { await session.create(at(i), value(i)); }
          catch (error) {
            if (!(error instanceof Denied)) throw error;
            await createJSON(dir, refused, { valueHash: hash(value(i)) });
            check(!await session.has(at(i)));
            manual = true;
          }
          if (!manual) await verify(session, i);
        } else manual = true;
      }
      await remember(dir, key, { manual, valueHash: hash(value(i)) });
    }, evidence(outcome), async () => {
      await guard();
      freshLook(access);
    });
    const result = await read(outcome);
    check(result.valueHash === hash(value(i)));
    manual = result.manual === true;
    if (manual) pending.push(i);
  }
  await step("approval-read-" + group, "repeat", async () => {
    let shown = false, failures = 0;
    let session: RoleStore | undefined;
    for (;;) {
      await guard();
      const block: Record<string, string> = {};
      const results: Array<Awaited<ReturnType<RoleStore["read"]>> | null> = [];
      try {
        session ??= await store();
        for (const i of keys) results.push(await session.has(at(i)) ? await session.read(at(i)) : null);
        failures = 0;
      } catch (error) {
        if (!shown || ++failures >= 10) throw error;
        session = undefined;
        await req.wait(15000);
        continue;
      }
      for (const [index, i] of keys.entries()) {
        const row = results[index];
        if (row) check(row.version === 1 && row.value === value(i));
        else {
          check(pending.includes(i));
          block[at(i).secretName] = value(i);
        }
      }
      if (!Object.keys(block).length) return;
      freshLook(access);
      if (!shown) {
        req.paste(block, hash(JSON.stringify(block)));
        shown = true;
      }
      await req.wait(15000);
    }
  }, undefined, guard);
  return async (operation: string) => {
    const i = operations.indexOf(operation);
    check(keys.includes(i));
    await guard();
    await verify(await store(), i);
    await guard();
  };
}
