/** The caller supplies the issuer-bound shipment pin and bootstrap body.
 * Fresh preparation also checks these same bytes before requesting signatures. */
import assert from "node:assert/strict";
import { lstat, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hash, privateDirectory } from "./backend-state.ts";
import { canonicalDigest, readPrivateBytes } from "./installed-records.ts";
import type { Web2BootstrapRelease } from "./installed-release.ts";
import { BEE_BINARY_SHA256, BEE_PAYLOAD, checkBeePayload } from "./web2-bee-payload.ts";

export async function verifyBeeShipment(boot: Web2BootstrapRelease, pin: string) {
  assert(typeof pin === "string" && /^[0-9a-f]{64}$/.test(pin) && !/^0+$/.test(pin),
    "web2_bee_shipment_pin");
  const parent = dirname(boot.root);
  const directory = join(parent, "bee-shipment-" + pin);
  const index = "shipment.json", body = "bootstrap-body.json";
  try {
    assert(directory !== boot.root);
    await privateDirectory(parent);
    await privateDirectory(directory);
    assert.deepEqual((await readdir(directory)).sort(), [index, body, BEE_PAYLOAD].sort());
    for (const name of [index, body])
      assert(((await lstat(join(directory, name))).mode & 0o7777) === 0o600);
    const bytes = await readPrivateBytes(join(directory, index), 16 * 1024 ** 2);
    assert.equal(hash(bytes), pin);
    const shipment = JSON.parse(bytes.toString("utf8"));
    assert.deepEqual(Object.keys(shipment).sort(), ["files", "schema"]);
    assert.equal(shipment.schema, "pirate.web2-release-shipment/2");
    const files = shipment.files;
    assert.deepEqual(Object.keys(files).sort(), [body, BEE_PAYLOAD, "image.tar",
      "release-build-manifest.json", "release-primary.tar", "web2-release-shipment-cli.py"].sort());
    const raw = await readPrivateBytes(join(directory, body), 16 * 1024 ** 2);
    assert.deepEqual(files[body], { size: raw.length, sha256: hash(raw) });
    assert.equal(canonicalDigest(JSON.parse(raw.toString("utf8"))), canonicalDigest(boot));
    const size = await checkBeePayload(join(directory, BEE_PAYLOAD));
    assert.deepEqual(files[BEE_PAYLOAD], { size, sha256: BEE_BINARY_SHA256 });
  } catch (cause) {
    throw new Error("web2_bee_shipment_unverified", { cause });
  }
}
