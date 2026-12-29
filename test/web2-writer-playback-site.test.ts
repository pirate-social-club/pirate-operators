// An ordinary `--site` on a writer whose playback is reserved or bound.
// Ways this can fail:
// 1. It writes its entry while a reservation holds the lock, and the reservation still reports success.
// 2. It admits a site after the reservation, so the reserved pair can never be used.
// 3. It replaces a row with a playback right by one without.
// 4. It stops, but has already changed a file or a service.
// 5. A record that is damaged or half finished counts as none.
// 6. An ordinary writer can no longer admit its site, admit it again, or get a lost list back.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

interface Row { name: string; exit: number; said: string; unchanged: boolean }
const fixture = join(import.meta.dirname, "fixtures/web2-writer-playback-site.py");
const site = (owner: string, playback = {}) => [{ id: "site-example", serviceIP: "192.0.2.1", serviceHash: "3".repeat(64),
  feedOwner: owner.repeat(40), allowedOrigins: ["https://site.example"], ...playback }];

test("an ordinary site never overtakes or replaces a reserved or bound playback", { timeout: 60_000 }, async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "writer-playback-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const { stdout } = await promisify(execFile)("/usr/bin/python3", ["-I", "-B", fixture, "drive", base]);
  const seen = JSON.parse(stdout) as Record<"ordinary" | "reserved" | "six", Row[]> & Record<string, unknown>;
  t.diagnostic(stdout.trim());
  const ends = (rows: Row[]) => rows.map(row => [row.name, row.exit, row.said, row.unchanged]);
  const busy = "setup_already_running";

  assert.deepEqual(ends(seen.ordinary), [
    ["install", 3, "awaiting_site", false],
    ["site", 0, "installed", false],
    ["other during site", 1, busy, true],
    ["reserve during site", 1, busy, true],
    ["install during site", 1, busy, true],
    ["again", 0, "installed", false],
    ["reserve", 1, "playback_writer_in_use", true],
    ["invalid", 1, "site_entry_invalid", true],
    ["install", 0, "installed", false],
    ["restored", 0, "installed", false],
  ]);
  assert.deepEqual([seen.first, seen.again, seen.restored], ["a", "b", "b"].map(owner => [site(owner), site(owner)]));

  assert.deepEqual(ends(seen.reserved), [
    ["install", 3, "awaiting_site", false],
    ["reserve", 0, "reserved", false],
    ["site during reserve", 1, busy, true],
    ["install during reserve", 1, busy, true],
    ["after", 1, "playback_writer_reserved", true],
    ["reserve", 0, "reserved", true],
    ["damaged", 1, "playback_writer_reserved", true],
    ["bound", 1, "playback_writer_reserved", true],
  ]);
  assert.deepEqual(seen.never, [null, null]);

  assert.deepEqual(ends(seen.six), [
    ["install", 3, "awaiting_site", false],
    ["site", 0, "installed", false],
    ["row before proxy", 1, "playback_writer_bound", true],
    ["install", 0, "installed", false],
    ["row and proxy", 1, "playback_writer_bound", true],
    ["proxy only", 1, "playback_writer_bound", true],
    ["unreadable", 1, "site_list_invalid", true],
  ]);
  const both = site("a", { playbackHash: "4".repeat(64) });
  assert.deepEqual(seen.playback, [both, both]);
});
