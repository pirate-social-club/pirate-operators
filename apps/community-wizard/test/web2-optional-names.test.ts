import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { wizardInputs } from "../../../test/fixtures/web2-wizard-inputs.ts";
import { createWeb2DnsSetup } from "../server/web2-dns-setup.ts";
import { createWeb2Setup } from "../server/web2-setup.ts";

// Ways saved optional names can fail the owner:
// 1. A closed tab or a restarted server loses a name or asks about a skip again.
// 2. Names saved for one web address appear on another, or are saved before
//    any address is verified.
// 3. Two tabs undo each other's change.
// 4. A name the host would refuse is saved, or replaces a good one.
// 5. Saving a name changes the enrollment draft, or a damaged file stops setup.

test("optional names stay with their verified web address across a restart", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "optional-names-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const inputs = await wizardInputs();
  let txt = "";
  const resolver = {
    resolveTxt: async () => [[txt]],
    resolve4: async () => [],
    resolve6: async () => [],
  };
  const open = async () => {
    const dns = await createWeb2DnsSetup({ directory, resolver });
    return createWeb2Setup(directory, { ...inputs, dns });
  };
  let setup = await open();
  const send = (action: string, body: object = {}) =>
    setup.send(action, { revision: setup.snapshot().revision, ...body });
  const verify = async (hostname: string) => {
    txt = (await send("dns-select", { name: "Harbor lights", hostname })).dns!.challenge!.value;
    await send("dns-check");
  };
  const hostname = "music.example";
  const save = (body: object) => send("names-save", { hostname, ...body });

  assert.equal(setup.snapshot().optionalNames, null);
  await assert.rejects(save({ skipped: true }), /web2_dns_control_required/);

  await verify(hostname);
  assert.deepEqual(setup.snapshot().optionalNames, { hostname, skipped: false, hns: null, ens: null });
  const { revision, selection, phase } = setup.snapshot();
  await save({ hns: " Listen.Soundroom " });
  await save({ ens: "Soundroom.eth" });
  await save({ skipped: true });
  const saved = { hostname, skipped: true, hns: "listen.soundroom", ens: "soundroom.eth" };
  assert.deepEqual(setup.snapshot().optionalNames, saved);
  assert.deepEqual(
    { revision: setup.snapshot().revision, selection: setup.snapshot().selection, phase: setup.snapshot().phase },
    { revision, selection, phase },
  );

  for (const hns of ["soundroom", "a.b.c", "listen.123", "listen.0x1f", "app.localhost", "xn--a.room", hostname, 7])
    await assert.rejects(save({ hns }), /handshake_name_invalid/, String(hns));
  for (const ens of ["soundroom", ".eth", "sound room.eth", 7])
    await assert.rejects(save({ ens }), /ens_mirror_name_invalid/, String(ens));
  await assert.rejects(save({ skipped: "yes" }), /optional_names_invalid/);
  await assert.rejects(save({ publish: true }), /optional_names_invalid/);
  await assert.rejects(send("names-save", { hostname: "other.example", hns: null }), /web2_revision_changed/);

  await setup.settled();
  setup = await open();
  assert.deepEqual(setup.snapshot().optionalNames, saved);
  const file = join(directory, "web2-optional-names.json");
  assert.equal((await stat(file)).mode & 0o777, 0o600);

  await save({ hns: null });
  assert.deepEqual(setup.snapshot().optionalNames, { ...saved, hns: null });

  await verify("songs.example");
  assert.deepEqual(setup.snapshot().optionalNames, {
    hostname: "songs.example",
    skipped: false,
    hns: null,
    ens: null,
  });

  await setup.settled();
  await writeFile(file, (await readFile(file, "utf8")).slice(0, 20));
  setup = await open();
  assert.equal(setup.snapshot().optionalNames?.ens, null);
  await send("names-save", { hostname: "songs.example", ens: "soundroom.eth" });
  assert.equal(setup.snapshot().optionalNames?.ens, "soundroom.eth");
  await setup.settled();
});
