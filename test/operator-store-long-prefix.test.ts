import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare } from "../harness/local-miniflare.ts";

// A Durable Object's SQLite refuses a LIKE pattern over 50 bytes. Node's own
// SQLite does not, so this runs the real store on the real storage.
const id = "3f0a1b2c-4d5e-4f60-8a7b-9c0d1e2f3a4b",
  other = "11111111-2222-4333-8444-555555555555",
  // studyId allows capitals and "_", which LIKE reads as "any character".
  loose = "lesson_aaaaaaaaaa",
  near = ["lessonXaaaaaaaaaa", "LESSON_aaaaaaaaaa"];
const intent = "intent:record_result:study:",
  sponsor = "sponsor:reservation:record_result:study:",
  slot = "studySpeechSlot:";
const rows: [string, unknown][] = [
  ...[id, other].flatMap((lesson): [string, unknown][] => [
    [`${slot}${lesson}:2:1`, "take-3"],
    [`${slot}${lesson}:1:2`, "take-2"],
    [`${slot}${lesson}:1:1`, "take-1"],
    [`${sponsor}${lesson}:1`, { state: "reserved" }],
    [`${intent}${lesson}:1`, { nonce: null }],
  ]),
  ...[loose, ...near].map((lesson): [string, unknown] => [`${slot}${lesson}:1:1`, lesson]),
  ["tx:0000000001", { ref: `study:${other}:1`, nonce: 1 }],
];
let runtime: Miniflare;
const ask = async (command: Record<string, unknown>) => {
  const response = await runtime.dispatchFetch("https://fixture.example/", {
    method: "POST",
    body: JSON.stringify(command),
  });
  return (await response.json()) as { value?: unknown; error?: string };
};

before(async () => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      sourcefile: "long-prefix-fixture.ts",
      contents: `import {DurableObject} from 'cloudflare:workers';
      import {Store} from './services/operator-store.ts';
      import {studyNativeEvidence} from './services/study-private-publication.ts';
      export class State extends DurableObject {
        constructor(ctx,env){super(ctx,env);this.store=new Store(ctx.storage);}
        async fetch(request){
          const c=await request.json();
          try {
            if(c.rows) for(const [key,value] of c.rows) this.store.set(key,value);
            return Response.json({value:
              c.prefix!==undefined ? this.store.entries(c.prefix) :
              c.lesson ? studyNativeEvidence(this.store,c.lesson,c.allowUnallocatedFirst) : null});
          } catch(error) {return Response.json({error:error.message});}
        }
      }
      export default {fetch(request,env){return env.STATE.getByName('fixture').fetch(request);}};`,
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd", "import"],
    target: "es2024",
    external: ["cloudflare:*", "node:*"],
    logLevel: "silent",
  });
  runtime = new Miniflare({
    modules: true,
    script: bundle.outputFiles[0]!.text,
    compatibilityDate: "2026-08-06",
    durableObjects: { STATE: { className: "State", useSQLite: true } },
  });
  assert.deepEqual(await ask({ rows }), { value: null });
});
after(async () => await runtime?.dispose());

const expected = (prefix: string) =>
  rows
    .filter(([key]) => key.startsWith(prefix))
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, value]) => ({ key, value }));

for (const [name, prefix, count] of [
  ["queued result", `${intent}${id}:`, 1],
  ["reserved sponsorship", `${sponsor}${id}:`, 1],
  ["speech slots", `${slot}${id}:`, 3],
] as const)
  test(`the ${name} of one lesson is found by its full id, in key order`, async () => {
    assert.equal(expected(prefix).length, count);
    assert.deepEqual(await ask({ prefix }), { value: expected(prefix) });
  });

test("a lesson that may stay private is told apart from one with other work", async () => {
  // As keepPrivate() asks: only the queued first result, nothing was sent.
  assert.deepEqual(await ask({ lesson: id, allowUnallocatedFirst: true }), { value: false });
  assert.deepEqual(await ask({ lesson: id }), { value: true });
  assert.deepEqual(await ask({ lesson: other, allowUnallocatedFirst: true }), { value: true });
});

test("a search never returns the rows of a lesson with a similar id", async () => {
  const prefix = `${slot}${loose}:`;
  assert.deepEqual(await ask({ prefix }), {
    value: [{ key: `${prefix}1:1`, value: loose }],
  });
});

test("short prefixes and the empty one return every row in key order", async () => {
  for (const prefix of ["tx:", slot, "intent:", ""])
    assert.deepEqual(await ask({ prefix }), { value: expected(prefix) }, `prefix "${prefix}"`);
});
