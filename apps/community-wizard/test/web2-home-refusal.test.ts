/** Failure modes written down before the code:
 * 1. The Docker command's HOME refusal reaches the page as an uncoded 502, so
 *    the operator cannot tell what to correct.
 * 2. The reply contains either HOME value.
 * 3. The mapping also releases a longer message, another spelling, another
 *    upper-case code or an ordinary error, any of which could hold a secret.
 *
 * The first case uses the real command runner, so a changed message there
 * breaks this test. No command starts, because the refusal comes first. */
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import dns from "node:dns/promises";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { runOwnedCommand, type OwnedCommandInput } from "../../../deploy/linux/backend-command.ts";
import { otherSites } from "../../../deploy/linux/community-return-other-site.ts";
import { CommunityError } from "../../../packages/community/common.ts";
import { createWizardServer } from "../server/http.ts";
import type { Web2Setup } from "../server/web2-setup.ts";

async function wizard(t: TestContext, send: () => Promise<unknown>) {
  const directory = await mkdtemp(join(tmpdir(), "wizard-home-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const server = createWizardServer(undefined, directory, { infisical: false, cloudflare: false }, {
    web2: { snapshot: () => ({}), send } as unknown as Web2Setup,
    authorizeWeb2: async () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const { csrf } = (await (await fetch(`${origin}/api/web2/state`)).json()) as { csrf: string };
  return async () => {
    const response = await fetch(`${origin}/api/web2/install`, {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json", "X-Wizard-Token": csrf },
      body: "{}",
    });
    const text = await response.text();
    return { status: response.status, text, code: (JSON.parse(text) as { code?: string }).code };
  };
}

test("the command runner's HOME refusal reaches the page as one fixed code without either value", async (t) => {
  const signedHome = "/fixture-signed-home";
  assert.notEqual(process.env.HOME, signedHome);
  const post = await wizard(t, () => runOwnedCommand({
    lease: { assertHeld: async () => {} },
    signal: new AbortController().signal,
    name: "home-refusal",
    environment: { HOME: signedHome },
  } as unknown as OwnedCommandInput));
  const reply = await post();
  assert.equal(reply.status, 409);
  assert.equal(reply.code, "backend_home_changed");
  assert(!reply.text.includes(signedHome));
  if (process.env.HOME && process.env.HOME !== "/") assert(!reply.text.includes(process.env.HOME));
});

test("every other message around that code stays withheld", async (t) => {
  let error: Error;
  const post = await wizard(t, async () => { throw error; });
  const assertion = (message: string) => new assert.AssertionError({ message });
  for (const candidate of [
    assertion("backend_HOME_changed: /fixture-private-home"),
    assertion("backend_HOME_changed\n/fixture-private-home"),
    assertion("Backend_HOME_changed"),
    assertion("backend_PATH_changed"),
    new Error("backend_HOME_changed"),
  ]) {
    error = candidate;
    const reply = await post();
    assert.equal(reply.status, 502, candidate.message);
    assert.equal(reply.code, undefined, candidate.message);
    assert(!/HOME|PATH|fixture-private-home/i.test(reply.text), candidate.message);
  }
});

// Ways to fail: the owner is only told to try again while the old server still pays
// and posts; the refusal is no coded one, so its text never reaches the page.
test("the refusals of a return say what to do about the old server", async (t) => {
  let refusal: () => Promise<unknown> = async () => {};
  const post = await wizard(t, () => refusal());
  const said = async (code: string) => {
    const reply = await post();
    assert.deepEqual([reply.status, reply.code], [code.endsWith("_unavailable") ? 503 : 409, code]);
    return (JSON.parse(reply.text) as { error: string }).error;
  };
  // The real lookup, whose failure was an ordinary error before.
  const resolvers = dns.getServers();
  const refusing = createSocket("udp4", (query, from) => {
    const answer = Buffer.from(query);
    answer.writeUInt16BE(0x8185, 2); // Refused.
    refusing.send(answer, from.port, from.address);
  });
  refusing.bind(0, "127.0.0.1");
  await once(refusing, "listening");
  dns.setServers([`127.0.0.1:${refusing.address().port}`]);
  t.after(() => { dns.setServers(resolvers); refusing.close(); });
  refusal = () => otherSites({ hostname: "community.example", own: [], old: [] });
  assert.match(await said("community_return_address_unread"), /address/);
  for (const [code, text] of [["community_return_too_early", /Wait five minutes/], ["community_return_old_site_answers", /old server still answers/],
    ["community_return_keys_in_use", /old server is still running.*destroyed/],
    ["community_return_other_release", /another version than the lost server/],
    ["web2_telegram_not_connected", /No Telegram bot is connected/],
    ["owner_authorization_outside_window", /Publishing has expired/],
    ["media_storage_bucket_gone", /Change the storage key/],
    ["web2_unknown_future_code", /This step didn’t finish/]] as const) {
    refusal = async () => assert.fail(code);
    assert.match(await said(code), text);
  }
  refusal = async () => {
    throw new CommunityError("community_return_other_release", 409, {
      copyRelease: "4".repeat(40),
      thisRelease: "5".repeat(40),
    });
  };
  assert.equal(
    await said("community_return_other_release"),
    `This server runs release ${"5".repeat(40)}, not the lost server’s ${"4".repeat(40)}. Nothing changed. Stop and check the setup log on this server.`,
  );
  refusal = async () => {
    throw new CommunityError("community_return_other_release", 409, {
      copyRelease: "missing",
      thisRelease: "5".repeat(40),
    });
  };
  assert.equal(
    await said("community_return_other_release"),
    `This server runs release ${"5".repeat(40)}, and the copy’s release note is missing. Nothing changed. Stop and check the setup log on this server.`,
  );
  refusal = async () => {
    throw new CommunityError("community_return_other_release", 409, {
      copyRelease: "damaged",
      thisRelease: "5".repeat(40),
    });
  };
  assert.equal(
    await said("community_return_other_release"),
    `This server runs release ${"5".repeat(40)}, and the copy’s release note is damaged. Nothing changed. Stop and check the setup log on this server.`,
  );
});
