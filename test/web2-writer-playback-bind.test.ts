// Binding two reserved playback rights to the one primary site of a writer.
// Ways this can fail:
// 1. It binds without a reservation, or with rights, a piece, an address or a site that were not reserved.
// 2. The two roles change places, or a second feed owner takes over.
// 3. A stop leaves a state in which an ordinary `--site` is accepted or the same command cannot finish.
// 4. It reports success although the running proxy did not start from the bound row.
// 5. Repeating it restarts the proxy, which would cut off a Live.
// 6. A right leaves its own file.
// 7. `--status` still sends the operator to `--site`, which refuses on this writer.
// 8. The list stays unreadable for the service account that plays a private Live, and the answer is still `bound`.
// 9. A missing right is not made, is made again after the reservation, is readable by others, or a stop loses it.
// 10. The writer and its proxy do not mean the same test piece.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

interface Row { name: string; exit: number | null; said: string; unchanged: boolean }
interface Seen {
  refused: [Row[], unknown];
  bound: Record<"first" | "again" | "admitted" | "kept" | "restored", unknown> &
    { rows: Row[]; restarts: number[]; shown: string[]; mode: number; lost: string; down: string; stopped: string };
  cuts: { at: string; rows: Row[]; said: unknown; admitted: unknown; again: unknown; last: Row; restarts: number }[];
  ordinary: string;
  made: Record<"None" | "before" | "after", { rows: Row[]; same: boolean; lost: boolean; kept: boolean;
    sizes: number[]; leftover: string[]; modes: string[] }>;
  stopped: Record<"settings" | "port" | "between" | "lost", [Row[], unknown, number]>;
}
const fixture = join(import.meta.dirname, "fixtures/web2-writer-playback-bind.py");
const digest = (text: string) => createHash("sha256").update(text.repeat(3)).digest("hex");
const piece = createHash("sha256").update("pirate private playback test piece\n").digest("hex");
const roles = { serviceIP: "192.0.2.1", serviceHash: digest("fixture-service-"), playbackHash: digest("fixture-playback-") };
const site = [{ id: "site-example", ...roles, feedOwner: "a".repeat(40), allowedOrigins: ["https://site.example"] }];
const answer = { writerHost: "writer.example", gatewayHost: "gateway.example", paidOwner: "0x" + "7".repeat(40),
  privateWriter: { ...roles, feedOwner: "0x" + "a".repeat(40), probeReference: piece, probeSha256: piece } };
const ends = (rows: Row[]) => rows.map(row => [row.name, row.exit, row.said, row.unchanged]);
const busy = "setup_already_running";

test("two reserved rights are bound to one site once, also after a stop at any step", { timeout: 120_000 }, async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "writer-bind-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const { stdout } = await promisify(execFile)("/usr/bin/python3", ["-I", "-B", fixture, "drive", base], { maxBuffer: 1 << 24 });
  t.diagnostic(stdout.trim());
  const { refused, bound, cuts, ordinary, stopped, made } = JSON.parse(stdout) as Seen;

  assert.deepEqual(ends(refused[0]), [
    ["not reserved", 1, "playback_not_reserved", true],
    ["reserve", 0, "reserved", false],
    ["other site", 1, "playback_site_changed", true],
    ["other address", 1, "playback_reservation_changed", true],
    ["other service", 1, "playback_service_changed", true],
    ["roles swapped", 1, "playback_service_changed", true],
    ["zero owner", 1, "playback_owner_invalid", true],
    ["bare owner", 1, "playback_owner_invalid", true],
    ["service missing", 1, "playback_right_missing", true],
    ["playback missing", 1, "playback_right_missing", true],
    ["playback changed", 1, "playback_reservation_changed", true],
    ["equal rights", 1, "playback_rights_equal", true],
    ["reservation damaged", 1, "playback_reservation_changed", true],
    ["sites.json present", 1, "playback_writer_in_use", true],
    ["public.json present", 1, "playback_writer_in_use", true],
  ]);
  assert.deepEqual(refused[1], [null, null]);

  assert.deepEqual(ends(bound.rows), [
    ["reserve", 0, "reserved", false],
    ["bind", 0, "bound", false],
    ["site during bind", 1, busy, true],
    ["reserve during bind", 1, busy, true],
    ["install during bind", 1, busy, true],
    ["other during bind", 1, busy, true],
    ["again", 0, "bound", true],
    ["other owner", 1, "playback_binding_changed", true],
    ["site", 1, "playback_writer_reserved", true],
    ["reserve", 1, "playback_writer_in_use", true],
    ["install", 0, "installed", false],
    ["row damaged", 1, "site_list_invalid", true],
    ["record damaged", 1, "playback_binding_changed", true],
    ["other right in the list", 1, "playback_binding_changed", true],
    ["ordinary row in the list", 1, "playback_binding_changed", true],
    ["status, list lost", 3, "proxy_outdated", true],
    ["site, list lost", 1, "playback_writer_reserved", true],
    ["restore", 0, "bound", false],
    ["restored by hand", 0, "bound", false],
    ["readable again", 0, "bound", true],
    ["status, list lost and proxy down", 3, "proxy_not_running", true],
    ["restore, proxy down", 1, "proxy_not_running", false],
    ["status, proxy down", 3, "proxy_not_running", true],
    ["install", 0, "installed", false],
    ["proxy back", 0, "bound", true],
    ["proxy outdated", 1, "proxy_outdated", true],
  ]);
  assert.deepEqual([bound.first, bound.again], [answer, answer]);
  assert.match(await readFile(join(import.meta.dirname, "../deploy/bee-writer/bee-proxy.mjs"), "utf8"),
    /const testPiece = Buffer\.from\('pirate private playback test piece\\n'\)/);

  for (const [at, seen] of Object.entries(made)) {
    assert.deepEqual(ends(seen.rows), [
      ...(at === "None" ? [] : [["cut", -9, "killed", false]]),
      ["reserve", 0, "reserved", false],
      ["reserve", 0, "reserved", true],
      ["service missing", 1, "playback_right_missing", true],
      ["reserve", 1, "playback_right_missing", true],
      ["bind", 0, "bound", false],
    ], at);
    assert.deepEqual({ ...seen, rows: 0 }, { rows: 0, same: true, lost: true, kept: true, sizes: [64, 64], leftover: [],
      modes: ["0o600", "0o755", "0o600", "0o700"] }, at);
  }
  assert.deepEqual([bound.admitted, bound.kept, bound.restored], [[site, site], [site, site], [answer, [site, site]]]);
  assert.deepEqual(bound.shown, []);
  assert.equal(bound.mode, 0o644);
  // First start, list restored, proxy down, started by the installer, outdated.
  assert.deepEqual(bound.restarts, [1, 1, 1, 2, 2]);

  for (const say of [bound.lost, bound.down]) {
    assert.match(say, /restore \S+sites\.json or repeat the --bind-playback command/);
    assert.doesNotMatch(say, /--site/);
    assert.match(say, /no Live is running and no replay is still being prepared/);
  }
  assert.match(bound.stopped, /install-writer\.py \S+choices\.json/);
  assert.match(ordinary, /--site \S+writer-site\.json/);
  assert.doesNotMatch(ordinary, /--bind-playback/);

  for (const [cause, code] of [["settings", "proxy_settings_refused"], ["port", "port_in_use"]] as const)
    assert.deepEqual([ends(stopped[cause][0]), ...stopped[cause].slice(1)], [[
      ["reserve", 0, "reserved", false],
      ["stopped", 1, code, false],
      ["site", 1, "playback_writer_reserved", true],
      ["other owner", 1, "playback_binding_changed", true],
      ["retry", 0, "bound", false],
      ["again", 0, "bound", true],
    ], [site, site], 1], cause);
  assert.deepEqual([ends(stopped.between[0]), ...stopped.between.slice(1)], [[
    ["reserve", 0, "reserved", false],
    ["cut", -9, "killed", false],
    ["install", 3, "awaiting_site", false],
    ["reserve", 0, "reserved", true],
    ["retry", 0, "bound", false],
  ], [site, site], 1]);
  assert.deepEqual([ends(stopped.lost[0]), ...stopped.lost.slice(1)], [[
    ["reserve", 0, "reserved", false],
    ["bind", 0, "bound", false],
    ["start record lost", 0, "bound", false],
    ["reservation lost", 1, "playback_not_reserved", true],
    ["reserve", 1, "playback_writer_in_use", true],
    ["reservation restored", 0, "bound", true],
  ], [site, site], 2]);

  const renames = ["playback-bound.json", "sites.json", "public.json", "pirate-writer-proxy.service", "started-pirate-writer-proxy.json"];
  assert.deepEqual(cuts.map(cut => cut.at), renames.flatMap(file => [`${file} before`, `${file} after`]));
  for (const { at, rows, said, admitted, again, last, restarts } of cuts) {
    const finished = at === "started-pirate-writer-proxy.json after";
    assert.deepEqual(ends(rows), [
      ["cut", -9, "killed", false],
      ["status", 3, "starting", true],
      ["site", 1, "playback_writer_reserved", true],
      ...at === "playback-bound.json before" ? [] : [["other owner", 1, "playback_binding_changed", true]],
      ["retry", 0, "bound", finished],
    ], at);
    assert.deepEqual([said, admitted, again], [answer, [site, site], answer], at);
    assert.deepEqual(ends([last]), [["again", 0, "bound", true]], at);
    // Stopped after the restart but before its record: nobody can use the site yet, so it starts once more.
    assert.equal(restarts, at === "started-pirate-writer-proxy.json before" ? 2 : 1, at);
  }
});
