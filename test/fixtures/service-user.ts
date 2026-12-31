import { rmSync } from "node:fs";
import { after } from "node:test";
import { shipmentRoot } from "./web2-shipment-root.ts";

// Root CI shards run each file as uid 0, and the collector socket rightly
// refuses root. Import this to run the file as the checkout's owner instead,
// with a temporary folder that this user can reach.
if (process.getuid!() === 0) {
  const folder = shipmentRoot();
  process.env.TMPDIR = folder;
  after(() => rmSync(folder, { recursive: true, force: true }));
}
