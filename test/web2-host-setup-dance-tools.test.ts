import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { verifyPinnedFfmpegTools } from "../deploy/linux/community-dance-renderer-ffmpeg.ts";

const run = promisify(execFile);
const program = join(import.meta.dirname, "../deploy/linux/web2-host-setup-cli.py");

// Ways this check can fail:
// 1. It comes after something has been made, or a site without Dance is asked too.
// 2. Setup accepts what the service refuses at its start, or the reverse.
// 3. The operator does not learn which package is missing.
const DRIVER = `
import importlib.util, json, sys
from pathlib import Path
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
base = Path(sys.argv[2])
class Machine(m.Host):
    ffmpeg, ffprobe = str(base / "bin/ffmpeg"), str(base / "bin/ffprobe")
    setup = base / "s"
    def check(self): pass
    def identity(self): return {}
class Begins(m.Setup):
    def space(self): raise m.Stop("reached_space_check")
    def directory(self, path, private=True): raise m.Stop("reached_first_folder")
m.Setup = Begins
sys.exit(m.main([str(base / "choices.json"), sys.argv[3]], Machine()))
`;

const encoders = " V....D libx264              libx264 H.264\n A....D aac                  AAC\n";
interface Tools { ffmpeg?: string; ffprobe?: string; encoders?: string }

async function setup(tools: Tools, features: string[], flag = "--without-comments") {
  const base = await mkdtemp(join(tmpdir(), "dance-tools-")), bin = join(base, "bin");
  try {
    await mkdir(bin);
    for (const tool of ["ffmpeg", "ffprobe"] as const) if (tools[tool]) await writeFile(join(bin, tool),
      `#!/bin/sh\ncase "$*" in\n-version) echo '${tool} version ${tools[tool]} Copyright' ;;\n*) printf '%s' '${tools.encoders ?? encoders}' ;;\nesac\n`,
      { mode: 0o755 });
    await writeFile(join(base, "choices.json"), JSON.stringify({ schema: "pirate.web2-host-setup/1", hostname: "a.example",
      serverIpv4: "203.0.113.10", shipment: { directory: base, sha256: "0".repeat(64) }, features }));
    const { stderr } = await run("/usr/bin/python3", ["-I", "-B", "-c", DRIVER, program, base, flag])
      .then(() => assert.fail("it must stop"), (error: { stderr: string }) => error);
    const service = await verifyPinnedFfmpegTools({ ffmpegPath: join(bin, "ffmpeg"), ffprobePath: join(bin, "ffprobe") })
      .then(() => true, () => false);
    assert.deepEqual((await readdir(base)).sort(), ["bin", "choices.json"]);
    return { report: JSON.parse(stderr) as Record<string, string>, service };
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}
const both = (version: string, more: Tools = {}): Tools => ({ ffmpeg: version, ffprobe: version, ...more });

test("setup and the service accept and refuse the same ffmpeg for Dance", async () => {
  const cases: [Tools, boolean][] = [
    [both("6.1.1-3ubuntu5"), true], [both("6.1"), true], [both("n6.1.2"), true],
    [{}, false], [{ ffmpeg: "6.1.1" }, false], [{ ffprobe: "6.1.1" }, false],
    [{ ffmpeg: "6.1.1", ffprobe: "6.1.2" }, false],
    [both("7.1"), false], [both("6.0.1"), false], [both("6.10"), false], [both("16.1"), false], [both("N-6.1"), false],
    [both("6.1.1", { encoders: " V....D libx264 x\n" }), false], [both("6.1.1", { encoders: " A....D aac x\n" }), false],
    [both("6.1.1", { encoders: " V....D libx264rgb x\n A....D aac x\n" }), false],
  ];
  await Promise.all(cases.map(async ([tools, good]) => {
    const { report, service } = await setup(tools, ["dance"]), name = JSON.stringify(tools);
    assert.equal(service, good, name);
    assert.equal(report.error, good ? "reached_space_check" : "dance_tools_missing", name);
  }));
});

test("setup names the package for Dance before it makes anything", async () => {
  const { report } = await setup({ ffmpeg: "6.1.1" }, ["study", "karaoke", "dance"]);
  assert.deepEqual(report, { error: "dance_tools_missing", ffmpeg: "6.1.1", ffprobe: "no answer",
    next: "Dance needs ffmpeg and ffprobe of the same version 6.1, with the encoders libx264 and aac. "
      + "Run sudo apt-get install --yes ffmpeg, then this command again. This run started no step." });
});

test("setup asks for no ffmpeg without Dance, nor to stop the attended service", async () => {
  assert.equal((await setup({}, ["live"])).report.error, "reached_space_check");
  assert.equal((await setup({}, ["dance"], "--stop-attended")).report.error, "reached_first_folder");
});
