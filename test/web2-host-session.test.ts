import assert from "node:assert/strict";
import test from "node:test";
import { createInstalledArtifactVerificationScope } from "../deploy/linux/installed-release.ts";
import { answerWeb2HostSession } from "../deploy/linux/web2-host-session-cli.ts";

// Ways this can fail: another command than the six runs with a remembered check,
// a failing command ends the session or loses its code, or output is lost.
const ask = (request: unknown) => answerWeb2HostSession(typeof request === "string" ? request : JSON.stringify(request), createInstalledArtifactVerificationScope());

test("the setup session runs only the six commands from signing to ready", async () => {
  const refused = { ok: false, out: "", err: '{"error":"web2_host_session_request_refused"}\n' };
  for (const request of ["", "not json", {}, [], [1], ["web2-host-agent-cli.ts"],
    ["web2-host-agent-cli.ts", "--action", "serve", "--config", "/x"],
    ["web2-host-issuer-cli.ts", "--action", "init", "--issuer-dir", "/x"],
    ["web2-host-provision-cli.ts", "--action", "prepare", "--config", "/x"],
    ["web2-host-provision-cli.ts", "--action", "status", "--config", "/x"],
    ["web2-host-agent-cli.ts", "--action", "emit-unit", "--action", "serve", "--config", "/x"],
    ["web2-service-boot.ts", "--action", "provision"], ["constructor", "--action", "sign"]])
    assert.deepEqual(await ask(request), refused, JSON.stringify(request));
});

test("a command that fails in the setup session answers with its own code and leaves console.error alone", async () => {
  const before = console.error;
  for (const [program, action, code] of [["issuer", "sign", "web2_issuer_cli_args_invalid"], ["provision", "provision", "web2_provision_fs_enoent"],
    ["agent", "emit-unit", "web2_agent_fs_enoent"]] as const) {
    const reply = await ask([`web2-host-${program}-cli.ts`, "--action", action, ...(program === "issuer" ? [] : ["--config", "/nonexistent-host-session/config.json"])]);
    assert.deepEqual([reply.ok, reply.out, JSON.parse(reply.err).error], [false, "", code]);
  }
  assert.equal(console.error, before);
});
