// Try-out only: gzip of the .eth page's first load, per module and per candidate.
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, type Plugin } from "vite";
import { bootLoader, gzipBytes, staticGraph } from "./lib/release.ts";

type Edit = readonly [file: string, from: string, to: string];
const player: Edit[] = [["src/listener/entry.tsx",
  'import { SongPlayer } from "../shell/reference/song-player.tsx";',
  'import { lazy } from "solid-js";\nconst SongPlayer = lazy(() => import("../shell/reference/song-player.tsx"), { export: "SongPlayer" });']];
const arabic: Edit[] = [["src/shell/player/playback-locale.ts", 'locale === "ar" ? playbackAr : playbackEn', "playbackEn"]];
const timeline: Edit[] = [["src/shell/player/playback-controls.tsx", "export function TrackTimeline(",
  "export function TrackTimeline(_props: unknown) { return null; }\nfunction UnusedTimeline("]];
const cases: Record<string, Edit[]> = {
  "0 as it is": [], "1 whole player later": player, "2 without Arabic playback texts": arabic,
  "3 without the timeline and slider": timeline, "4 both 2 and 3": [...arabic, ...timeline],
};
let base = 0;
for (const [name, edits] of Object.entries(cases)) {
  const done = new Set<Edit>();
  const rows: { id: string; bytes: number; gzip: number; chunk: string }[] = [];
  const plugin: Plugin = {
    name: "measure", enforce: "pre",
    transform(code, id) {
      let out = code;
      for (const edit of edits) if (id.endsWith("/" + edit[0])) {
        if (out.split(edit[1]).length !== 2) throw new Error("edit does not fit " + edit[0]);
        out = out.replace(edit[1], () => edit[2]); done.add(edit);
      }
      return out === code ? undefined : { code: out, map: null };
    },
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) if (chunk.type === "chunk")
        for (const [id, m] of Object.entries(chunk.modules)) if (m.code)
          rows.push({ id: id.replace(/^.*\/(node_modules|apps\/web)\//, ""), bytes: m.code.length, gzip: gzipBytes(m.code), chunk: chunk.fileName });
    },
  };
  const outDir = await mkdtemp(join(tmpdir(), "eth-size-"));
  await build({ configFile: "vite.listener.config.ts", logLevel: "warn", plugins: [plugin], build: { outDir, emptyOutDir: false } });
  if (done.size !== edits.length) throw new Error("an edit was not used: " + name);
  const manifest = JSON.parse(await readFile(join(outDir, ".vite/manifest.json"), "utf8"));
  const graph = staticGraph(manifest, "src/listener/entry.tsx");
  const files = await Promise.all(graph.map(async c => ({ file: c.file, gzip: gzipBytes(await readFile(join(outDir, c.file))) })));
  const styles = [...new Set(graph.flatMap(c => c.css ?? []))].map(f => "/" + f);
  const boot = gzipBytes(bootLoader({ version: "0.0.0+aaaaaaaa", entry: "/" + graph[0]!.file, preloads: graph.slice(1).map(c => "/" + c.file), styles }));
  const total = boot + files.reduce((sum, f) => sum + f.gzip, 0);
  if (!base) base = total;
  console.log(`SIZE ${name}: first load ${total}, saves ${base - total}, room under 100000: ${100000 - total}`);
  const first = new Set(graph.map(c => c.file));
  const later = Object.values(manifest as Record<string, { file: string }>).map(c => c.file).filter(f => f.endsWith(".js") && !first.has(f));
  for (const f of files) console.log(`SIZE   ${f.gzip} ${f.file}`);
  console.log(`SIZE   ${boot} boot`);
  for (const f of new Set(later)) console.log(`SIZE   later: ${gzipBytes(await readFile(join(outDir, f)))} ${f}`);
  if (name.startsWith("0")) for (const r of rows.sort((a, b) => b.gzip - a.gzip)) console.log(`SIZE   module ${r.gzip} of ${r.bytes} ${r.id}`);
}
