import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";

// What a caller of the standalone receiver may see when it refuses: always
// `shipment_refused`, plus the code of a check that the receiver itself wrote.
// Everything else (paths, OS messages, input text, tracebacks) stays inside.
const source = resolve("deploy/linux/web2-release-shipment-cli.py");
const generic = '{"error":"shipment_refused"}\n';
const coded = (code: string) => `{"error":"shipment_refused","code":"${code}"}\n`;
const sha = (data: string) => createHash("sha256").update(data).digest("hex");
const root = process.getuid!() === 0 && "the receiver refuses root";

// Every code that the receiver raises, in its own words.
const codes = `archive_end_invalid bee_digest_mismatch bee_install_changed bee_inventory bee_policy_mismatch
  bee_promotion_refused bee_shipment_changed bee_shipment_missing bootstrap_mismatch build_unqualified
  checkout_refused checksum_mismatch configuration_mount_missing destination_exists directory_changed
  directory_invalid docker_store_mode_ambiguous file_changed file_invalid file_unexpected
  filesystem_sync_unsupported image_config_mismatch image_id_mismatch image_index_mismatch
  image_layer_digest_mismatch image_layout_invalid image_member_invalid image_rootfs_invalid image_tag_refused
  import_already_running inspect_mismatch member_invalid member_order_invalid non_root_required oci_binding_conflict
  oci_binding_readback_mismatch owner_changed pair_mismatch path_invalid pin_mismatch promotion_refused
  release_bytes_mismatch release_map_mismatch resource_dir_invalid resource_dir_required runtime_mount_invalid
  runtime_mount_missing runtime_path_invalid shipment_incomplete shipment_invalid target_image_mismatch
  target_paths_mismatch target_port_mismatch tree_bytes_mismatch tree_incomplete`.split(/\s+/);

function python(script: string, stdout: "pipe" | number = "pipe") {
  const load = `import importlib.util, sys
spec = importlib.util.spec_from_file_location("receiver", ${JSON.stringify(source)})
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
`;
  return spawnSync("/usr/bin/python3", ["-I", "-B", "-c", load + script],
    { encoding: "utf8", stdio: ["ignore", stdout, "pipe"], env: { PATH: "/usr/bin:/bin" } });
}
/** Run the receiver's real entry point with its work replaced by `body`. */
const entry = (body: string) => python(`def main():\n    ${body}\nr.main = main\nr.entry()\n`);

function inbox(t: TestContext, shipment?: string) {
  const dir = mkdtempSync(join(tmpdir(), "private-host-path-"));
  t.after(() => rmSync(dir, { recursive: true }));
  copyFileSync(source, join(dir, "web2-release-shipment-cli.py"));
  if (shipment !== undefined) writeFileSync(join(dir, "shipment.json"), shipment, { mode: 0o600 });
  return { dir, run: (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync("/usr/bin/python3",
      ["-I", "-B", join(dir, "web2-release-shipment-cli.py"), ...args],
      { encoding: "utf8", cwd: dir, env: { PATH: "/usr/bin:/bin" } });
    return { status, stdout, stderr };
  } };
}

test("the allowlist is exactly the literal codes the receiver raises", () => {
  const result = python(`import ast, json
calls = [n for n in ast.walk(ast.parse(open(${JSON.stringify(source)}).read()))
         if isinstance(n, ast.Call) and getattr(n.func, "id", None) == "require"]
raised = {ast.literal_eval(n.args[1]) for n in calls if len(n.args) > 1} | {"shipment_invalid"}
print(json.dumps([sorted(raised), sorted(r.SAFE_CODES)]))`);
  assert.equal(result.status, 0, result.stderr);
  const [raised, allowed] = JSON.parse(result.stdout);
  assert.deepEqual(raised, codes);
  assert.deepEqual(allowed, codes);
});

test("every existing refusal code reaches the caller verbatim", () => {
  const result = python(`import json
print(json.dumps({c: r.refusal(r.Refused(c)) for c in ${JSON.stringify(codes)}}))`);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), Object.fromEntries(codes.map((code) => [code, coded(code).trimEnd()])));
  const { status, stdout, stderr } = entry('r.require(False, "image_id_mismatch")');
  assert.deepEqual({ status, stdout, stderr }, { status: 1, stdout: "", stderr: coded("image_id_mismatch") });
});

test("unexpected exceptions and unlisted codes become the generic refusal", () => {
  for (const body of [
    'open("/secret/host/path")',
    'raise OSError(5, "Input/output error", "/secret/host/path")',
    'raise RuntimeError("secret")',
    'raise KeyError("image_id_mismatch")',
    // The text of a listed code is not enough. Only the receiver's own check counts.
    'raise ValueError("image_id_mismatch")',
    'r.require(False, "unlisted_code")',
    'r.require(False, "/secret/host/path")',
    'r.require(False, ["image_id_mismatch"])',
    'raise r.Refused()',
    'raise r.Refused("image_id_mismatch", "/secret/host/path")',
    'raise MemoryError()',
    'main()',
  ]) {
    const { status, stdout, stderr } = entry(body);
    assert.deepEqual({ status, stdout, stderr }, { status: 1, stdout: "", stderr: generic }, body);
  }
});

test("an interrupt ends the process by its signal without a traceback", () => {
  const { signal, stdout, stderr } = entry("raise KeyboardInterrupt()");
  assert.deepEqual({ signal, stdout, stderr }, { signal: "SIGINT", stdout: "", stderr: generic });
});

test("a receipt that cannot be written is a refusal, not an interpreter message", () => {
  const { status, stderr } = python(`sys.stdout = open("/dev/full", "w")
r.main = lambda: print("receipt")
r.entry()`);
  assert.deepEqual({ status, stderr }, { status: 1, stderr: generic });
});

test("the shipped command reports its own checks and hides everything else", { skip: root }, (t) => {
  const refused = (stderr: string) => ({ status: 1, stdout: "", stderr });
  const broken = '{"/secret/host/path": ';
  const { dir, run } = inbox(t, broken);
  assert.deepEqual(run("verify", dir, sha("another shipment")), refused(coded("pin_mismatch")));
  assert.deepEqual(run("verify", "relative", sha(broken)), refused(coded("path_invalid")));
  assert.deepEqual(run("remove", dir, sha(broken)), refused(coded("shipment_invalid")));
  assert.deepEqual(run("verify", dir, sha(broken)), refused(generic)); // JSONDecodeError
  assert.deepEqual(run(), refused(generic)); // argument unpacking
  chmodSync(join(dir, "shipment.json"), 0o644);
  assert.deepEqual(run("verify", dir, sha(broken)), refused(coded("file_invalid")));
  chmodSync(dir, 0o755);
  assert.deepEqual(run("verify", dir, sha(broken)), refused(coded("directory_invalid")));
  const empty = inbox(t);
  assert.deepEqual(empty.run("verify", empty.dir, sha("")), refused(generic)); // FileNotFoundError
  mkdirSync(join(empty.dir, "shipment.json"));
  assert.deepEqual(empty.run("verify", empty.dir, sha("")), refused(coded("file_invalid")));
});

test("the times of the parts follow the receipt of import and check only", () => {
  const times = (action: string, after = "pass", before = "pass") => {
    const { status, stdout, stderr } = python(`import os
sys.argv[1:] = [${JSON.stringify(action)}]
def main():
    with r.part("write_tree"): pass
    print("receipt")
    ${after}
r.main = main
${before}
r.entry()`);
    return { status, stdout, stderr };
  };
  for (const action of ["import", "check"]) {
    const { stderr, ...rest } = times(action);
    assert.deepEqual(rest, { status: 0, stdout: "receipt\n" });
    assert.match(stderr, /^\{"part":"write_tree","elapsedMs":\d+\}\n$/);
  }
  // The guide runs this one in a terminal.
  assert.deepEqual(times("verify"), { status: 0, stdout: "receipt\n", stderr: "" });
  assert.equal(times("import", 'r.require(False, "image_id_mismatch")').stderr, coded("image_id_mismatch"));
  // A published release stays a success if nobody can read the times.
  assert.deepEqual(times("import", "pass", 'os.dup2(os.open("/dev/full", os.O_WRONLY), 2)'), { status: 0, stdout: "receipt\n", stderr: "" });
});
