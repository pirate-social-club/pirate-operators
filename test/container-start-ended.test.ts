// A second collector may open only when the application that held the first has
// ended. A wrong yes here could post a song twice, so everything that is not
// Docker's own word about this very start of this very container is a no.
import assert from "node:assert/strict";
import test from "node:test";
import { containerStartEnded } from "../deploy/linux/container-lifetime.ts";

const started = { key: "application", id: "1".repeat(64), startedAt: "2026-12-31T08:00:00.123456789Z" };
const later = "2026-12-31T08:00:00.12345679Z";
const running = { Running: true, Paused: false, Restarting: false, Pid: 71, StartedAt: started.startedAt };
const stopped = { ...running, Running: false, Pid: 0 };
const row = (State: object, Id: unknown = started.id) => ({ Id, State });

for (const [name, actual] of Object.entries({
  "stopped since": row(stopped),
  "started again": row({ ...running, StartedAt: later }),
  "started again and stopped": row({ ...stopped, StartedAt: later }),
})) test("over: " + name, () => assert.equal(containerStartEnded(started, actual), true));

for (const [name, actual] of Object.entries({
  "still running": row(running),
  "paused": row({ ...running, Paused: true }),
  "restarting": row({ ...stopped, Restarting: true }),
  "a process is still named": row({ ...stopped, Pid: 71 }),
  "an earlier start": row({ ...stopped, StartedAt: "2026-12-31T07:00:00Z" }),
  "an unreadable time": row({ ...stopped, StartedAt: "soon" }),
  "no time": row({ ...stopped, StartedAt: undefined }),
  "part of the state is missing": row({ Running: false, StartedAt: started.startedAt }),
  "another container that stopped": row(stopped, "2".repeat(64)),
  "another container that started later": row({ ...running, StartedAt: later }, "2".repeat(64)),
  "no container": null,
  "no state": { Id: started.id },
})) test("not proven: " + name, () => assert.equal(containerStartEnded(started, actual), false));
