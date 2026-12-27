// Pause immediately before the real publication syscall, inside any lock
// the starter holds. Only this child process sees the scheduling barrier.
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { startPrivateLivePeer } from "../../deploy/bee-writer/private-live-peer.ts";

const [, , directory, raw, gate] = process.argv;
if (gate) {
  const link = fs.linkSync;
  fs.linkSync = (source, target) => {
    process.send!("publishing");
    const wait = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 15_000;
    while (!fs.existsSync(gate)) {
      if (Date.now() >= deadline) throw Error("publication barrier timed out");
      Atomics.wait(wait, 0, 0, 5);
    }
    link(source, target);
  };
  syncBuiltinESMExports();
}

process.send!("ready");
await once(process, "message");
try {
  const peer = await startPrivateLivePeer(directory!, raw!, async () => new Response(String(process.pid)));
  process.send!("serving");
  await once(process, "message");
  await peer.close();
  process.send!("closed");
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  process.send!("occupied");
}
