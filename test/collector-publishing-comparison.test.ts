import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import test from "node:test";
import { buildManagedWeb2WorkerBundle } from "../harness/managed-package.ts";
import { hashText } from "../packages/community/common.ts";

const files = [
  "packages/recognition/canonical-protocol.ts",
  "services/shared-recognition-configuration.ts",
  "services/shared-recognition-runtime.ts",
];
const entry = "services/managed-publishing-worker.ts";

// Zero-based UTF-8 byte ranges. A longer replacement is synchronised on
// unchanged bytes. Include twelve bytes on either side of each change.
function changes(a: Buffer, b: Buffer) {
  let i = 0, j = 0;
  const rows = [];
  while (i < a.length || j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    const x = i, y = j;
    if (a.length === b.length) {
      while (i < a.length && a[i] !== b[j]) { i++; j++; }
    } else {
      const anchors = new Map<string, number>();
      let found = false;
      for (let k = 0; x+k+20 <= a.length || y+k+20 <= b.length; k++) {
        const left = a.toString("hex", x+k, x+k+20), right = b.toString("hex", y+k, y+k+20);
        if (left.length === 40) anchors.set("a"+left, x+k);
        if (right.length === 40) anchors.set("b"+right, y+k);
        const v = anchors.get("b"+left), u = anchors.get("a"+right);
        if (v !== undefined) { i=x+k; j=v; found=true; break; }
        if (u !== undefined) { i=u; j=y+k; found=true; break; }
      }
      if (!found) { i=a.length; j=b.length; }
    }
    rows.push([x, i, y, j, a.toString("utf8", Math.max(0,x-12), i+12), b.toString("utf8", Math.max(0,y-12), j+12)]);
  }
  return rows;
}

test("measure all shared publishing inputs against the approved main bundle", async () => {
  const standard = (await buildManagedWeb2WorkerBundle(entry)).outputFiles![0]!.text;
  const main = await Promise.all(files.map(file => readFile("test/fixtures/publishing-main/"+basename(file)+".txt", "utf8")));
  const branch = await Promise.all(files.map(file => readFile(file, "utf8")));
  const groups: number[] = [];
  for (const identifiers of [true, false]) {
    const mode = identifiers ? "package" : "unrenamed";
    const outputs = new Map<string, { masks: number[]; bytes: Buffer }>();
    for (let mask = 0; mask < 8; mask++) {
      const seen = new Set<number>();
      const bundle = await buildManagedWeb2WorkerBundle(entry, { identifiers, sources: {
        name: "shared-input-comparison",
        setup(build) {
          build.onLoad({ filter: /\/(canonical-protocol|shared-recognition-configuration|shared-recognition-runtime)\.ts$/ }, args => {
            const i = files.findIndex(file => resolve(file) === args.path);
            if (i === -1) return;
            seen.add(i);
            return { contents: (mask & (1 << i) ? branch : main)[i], loader: "ts" };
          });
        },
      } });
      assert.equal(seen.size, 3);
      const output = bundle.outputFiles![0]!;
      const digest = hashText(output.text);
      const bytes = Buffer.from(output.contents);
      console.log("identity", mode, mask, digest, bytes.length);
      const group = outputs.get(digest);
      if (group) {
        assert.ok(group.bytes.equals(bytes));
        group.masks.push(mask);
      } else outputs.set(digest, { masks: [mask], bytes });
      if (identifiers && mask === 7) assert.ok(standard === output.text, "source overlay changed the ordinary output");
    }
    const distinct = [...outputs.values()];
    groups.push(distinct.length);
    for (const [index, left] of distinct.entries()) for (const right of distinct.slice(index+1)) {
      const pair = mode+"-"+left.masks.join("")+"-vs-"+right.masks.join("");
      const rows = changes(left.bytes, right.bytes);
      console.log("places", pair, rows.length, JSON.stringify(rows.slice(0,3)));
      if (rows.length <= 3) continue;
      const encoded = gzipSync(JSON.stringify(rows)).toString("base64");
      for (let start = 0; start < encoded.length; start += 4096)
        console.log("ranges-gzip-base64", pair, start, encoded.slice(start, start+4096));
    }
    if (identifiers) assert.equal(hashText(distinct[0].bytes.toString("utf8")),
      "0xb21a6605df791e1f440e6e9128b44cb38d97170abf17c03431ab3b5ede960c15");
  }
  console.log("distinct outputs", groups.join(","));
  assert.equal(groups[1], 1);
});
