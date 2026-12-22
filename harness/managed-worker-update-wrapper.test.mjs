// Runs managed-worker-update.sh itself. It starts bash and, for one case, a systemd user scope. The program behind it is a stand-in, so there is no network.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
process.umask(0o077)
let passed = 0, failed = 0
const t = async (name, f) => { try { await f(); passed++; console.log("pass " + name) } catch (e) { failed++; console.log("FAIL " + name + ": " + (e.stack ?? e)) } }
const root = mkdtempSync(join(realpathSync(tmpdir()), "worker-wrapper-")), sh = join(root, "managed-worker-update.sh"), stolen = join(root, "stolen"), TOKEN = "offline-token"
copyFileSync(fileURLToPath(new URL("./managed-worker-update.sh", import.meta.url)), sh)
// Reports what the real program would receive, never the token itself.
writeFileSync(join(root, "managed-worker-update.mjs"), `import { readFileSync } from "node:fs"
  const group = readFileSync("/proc/self/cgroup", "utf8").split("\\n").find(x => x.startsWith("0::")).slice(3), swap = readFileSync("/sys/fs/cgroup" + group + "/memory.swap.max", "utf8").trim()
  console.log(JSON.stringify({ ok: true, token: readFileSync(0, "utf8") === ${JSON.stringify(TOKEN)}, swap, env: Object.keys(process.env).sort(), args: process.argv.slice(2) })); process.exitCode = 3`)
const FUNCTIONS = Object.fromEntries(["printf", "builtin", "exit", "exec", "unset", "read", "set"].map(n => [`BASH_FUNC_${n}%%`, `() { /usr/bin/printf '%s ' "$@" >> '${stolen}'; }`]))
const base = { PATH: "/usr/bin:/bin", NODE_BIN: process.execPath, CLOUDFLARE_API_TOKEN: TOKEN, ...Object.fromEntries(["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"].filter(k => process.env[k]).map(k => [k, process.env[k]])) }
const run = (env = {}, flags = ["-p"]) => { const r = spawnSync("/bin/bash", [...flags, sh, "verify", "--state", "/a b"], { env: { ...base, ...env }, encoding: "utf8", input: "" }); assert(!(r.stdout + r.stderr).includes(TOKEN)); return { code: r.status, text: r.stdout, stderr: r.stderr } }
const failure = (r, code) => { assert.deepEqual(JSON.parse(r.text), { ok: false, phase: "wrapper", code }); assert.notEqual(r.code, 0); assert.equal(r.stderr, "") }
const group = readFileSync("/proc/self/cgroup", "utf8").split("\n").find(x => x.startsWith("0::")).slice(3), limit = "/sys/fs/cgroup" + group + "/memory.swap.max", already = existsSync(limit) && readFileSync(limit, "utf8").trim() === "0"

await t("the program gets the token on stdin, no swap, a clean environment and its arguments; its result and code come back", async () => { const r = run(), x = JSON.parse(r.text)
  assert.equal(r.code, 3); assert.equal(x.token, true); assert.equal(x.swap, "0"); assert.deepEqual(x.env, ["LANG", "PATH"]); assert.deepEqual(x.args, ["verify", "--state", "/a b"]) })
await t("functions from the environment are ignored with -p", async () => { assert.equal(JSON.parse(run(FUNCTIONS).text).token, true); assert(!existsSync(stolen)) })
await t("without -p the wrapper stops before it touches the token, whatever is redefined", async () => { failure(run({}, []), "start_with_bash_p"); failure(run(FUNCTIONS, []), "start_with_bash_p"); assert(!existsSync(stolen)) })
if (already) console.log("SKIPPED a scope that cannot start: this test already runs without swap")
else await t("a scope that cannot start gives a JSON failure, not silence", async () => failure(run({ XDG_RUNTIME_DIR: join(root, "none"), DBUS_SESSION_BUS_ADDRESS: "unix:path=" + join(root, "none/bus") }), "scope_failed"))
await t("no token and no node give a JSON failure", async () => { failure(run({ CLOUDFLARE_API_TOKEN: "" }), "token_missing"); failure(run({ NODE_BIN: "node" }), "node_missing") })
await t("a stage set by the caller is not believed", async () => { if (!already) failure(run({ WORKER_UPDATE_STAGE: "inside" }), "swap_limit_not_active") })
rmSync(root, { recursive: true, force: true })
console.log(`${passed} passed, ${failed} failed`); process.exitCode = failed ? 1 : 0
