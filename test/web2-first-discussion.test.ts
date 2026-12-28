// The first v1 site must open with verified discussion, because an ordinary
// upgrade refuses to add it. Ways this can fail:
// 1. A missing, disabled or mistyped request is prepared and signed.
// 2. A later run forgets the requirement, or takes the ID from the file that it checks.
// 3. A refused file cannot be corrected, although nothing was prepared.
// 4. Any other installation, or a return, gets a requirement that nobody asked for.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { hash } from "../deploy/linux/backend-state.ts";
import { hostServices } from "../deploy/linux/web2-host-compose.ts";
import { h, hostServicesFixture } from "./fixtures/web2-host-setup.ts";

const run = promisify(execFile);
const program = join(import.meta.dirname, "../deploy/linux/web2-host-setup-cli.py");
const agreed = "agreed-discussion", option = ["--require-discussion", agreed];

/** The real arguments, choices file, record, order and services digest. The
 * steps that need a server only note that they ran. */
const DRIVER = `
import importlib.util, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("setup", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
base = Path(sys.argv[2])
class Machine(m.Host):
    setup, keys, library, runtime, tmpfiles, roots = base / "s", base / "k", base / "lib", base / "run", base / "tmpfiles", ()
    updates = type(m.Host.updates)(base / "system")
    def check(self): self.tmpfiles.mkdir(exist_ok=True)
    def account(self, name, home): pass
    def own(self, path): pass
    def identity(self): return {}
    def port_free(self, port): return True
    def root(self, argv, **options): return 0, ""
def work(name, value):
    def action(self, *args):
        with open(base / "trace", "a") as f: f.write(name + "\\n")
        return value
    return action
class Invented(m.Setup):
    def space(self): pass
    def owned(self, adopt=True): pass
values = {"verify": {"release": str(base / "release"), "plans": str(base / "state/plans")}, "identities": {"identities": {}}, "compose": {}}
for name, method in {**{n: n for n in ("shipment", "engine", "caddy", "verify", "clear", "tools", "image", "folders", "issuer", "identities",
        "measure", "compose", "recognition", "check", "preflight", "prepare", "review", "temporary_agent", "provisioned", "credential",
        "ready", "attend")}, "install": "layout", "signed": "sign", "agent_unit": "agent", "units": "install_units"}.items():
    setattr(Invented, method, work(name, values.get(name, True)))
m.Setup = Invented
sys.exit(m.main(sys.argv[3:], Machine()))
`;

async function machine(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "first-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const choices = join(base, "choices.json"), file = join(base, "services.json");
  const chosen = { schema: "pirate.web2-host-setup/1", hostname: "a.example", serverIpv4: "203.0.113.10", features: [], serviceUser: "pirate",
    shipment: { directory: join(base, "shipment"), sha256: "0".repeat(64) } };
  const setup = async (change: object, ...args: string[]) => {
    await writeFile(choices, JSON.stringify({ ...chosen, ...change }));
    const done = await run("/usr/bin/python3", ["-I", "-B", "-c", DRIVER, program, base, choices, ...args])
      .then(o => ({ ...o, code: 0 }), (e: { stdout: string; stderr: string; code: number }) => e);
    const rows = done.stdout.split("\n").filter(Boolean).map(row => JSON.parse(row));
    return { code: done.code, error: done.stderr ? JSON.parse(done.stderr).error : undefined, status: rows.at(-1)?.status,
      required: rows.find(row => "requiredDiscussionAppId" in row)?.requiredDiscussionAppId };
  };
  /** Saves the operator's file, and gives the choices that name it. */
  const services = async (value: unknown) => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    await writeFile(file, text);
    return { services: { file, sha256: hash(text) } };
  };
  const text = (path: string) => readFile(join(base, path), "utf8").catch(() => "");
  const journal = () => text("s/a-example/steps.json");
  const trace = async () => (await text("trace")).split("\n").filter(Boolean);
  return { setup, services, journal, trace };
}
const frozen = ["compose", "recognition", "prepare", "review", "signed"];

test("a first v1 site prepares nothing until its services request the discussion agreed before them", async t => {
  const { setup, services, journal, trace } = await machine(t), communityId = h("a");
  const published = await hostServicesFixture(communityId, []);
  assert.deepEqual(await setup({}, ...option), { code: 3, error: undefined, status: "awaiting_services", required: agreed });

  const saved = await journal(), before = await trace(), request = { requested: true, veryAppId: agreed };
  const wrong = [undefined, null, agreed, { enabled: false, veryAppId: agreed }, { requested: true }, { ...request, veryAppId: "other-valid-app" },
    { ...request, requested: 1 }, { ...request, requested: false }, { ...request, enabled: false }]
    .map(songEngagement => ({ ...published, songEngagement }));
  for (const [index, value] of [...wrong, [], "{"].entries()) {
    // No later run repeats the option. The approving run is held to it as well.
    for (const args of [[], ["--approve", "a".repeat(64)]]) {
      const label = "case " + index + " " + args.join(" "), done = await setup(await services(value), ...args);
      assert.deepEqual([done.code, done.error], [1, "discussion_requirement_unmet"], label);
      assert.deepEqual([await journal(), await trace()], [saved, before], label);
    }
  }
  // The ID of a wrong file cannot replace the recorded one, and nothing can drop it.
  const other = await services({ ...published, songEngagement: { ...request, veryAppId: "other-valid-app" } });
  assert.equal((await setup(other, "--require-discussion", "other-valid-app")).error, "choices_changed");
  assert.deepEqual([await journal(), await trace()], [saved, before]);
  assert(!before.some(name => frozen.includes(name)));

  const input = { ...published, songEngagement: request };
  assert.deepEqual(await setup(await services(input)), { code: 0, error: undefined, status: undefined, required: agreed });
  assert.deepEqual((await trace()).filter(name => frozen.includes(name)), frozen);
  // What setup accepts is what the host puts into the policy that it signs.
  const profile = hostServices(input, [], { rewardsProgramId: h("b") }).songEngagement;
  assert(profile && "requested" in profile);
  assert.deepEqual([profile.requested, profile.appId, profile.communityId], [true, agreed, communityId]);
});

test("the agreed ID must be usable text and come before any services file", async t => {
  const { setup, services, journal, trace } = await machine(t);
  for (const id of ["", "<VERY_APP_ID>", "bad.id", "a".repeat(129), agreed + "\n"])
    assert.equal((await setup({}, "--require-discussion", id)).error, "discussion_app_id_invalid", id);
  const given = await services({ songEngagement: { requested: true, veryAppId: agreed } });
  assert.equal((await setup(given, ...option)).error, "discussion_requirement_after_services");
  const returning = { returning: { directory: "/nonexistent/opened", copySha256: "1".repeat(64) } };
  assert.equal((await setup(returning, ...option)).error, "discussion_requirement_return_refused");
  assert.deepEqual([await journal(), await trace()], ["", []]);
});

test("an installation without the option keeps its own choice about discussion", async t => {
  const { setup, services, journal } = await machine(t);
  assert.deepEqual(await setup({}), { code: 3, error: undefined, status: "awaiting_services", required: undefined });
  const saved = await journal();
  assert(!("discussionAppId" in JSON.parse(saved).choices));
  // It is not turned into a first v1 site halfway.
  assert.equal((await setup({}, ...option)).error, "choices_changed");
  assert.equal(await journal(), saved);
  assert.deepEqual(await setup(await services({})), { code: 0, error: undefined, status: undefined, required: undefined });
});
