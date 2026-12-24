// The setup program keeps its logins. How that could fail: questions at the same
// time log in several times; a login that is about to end, was withdrawn or never
// succeeded is used again; one identity gets the login of the other; or a login
// stays after the program has finished.
import assert from "node:assert/strict";
import test from "node:test";
import { readSecret } from "../harness/launch-deploy.ts";
import { keptLogins } from "../harness/launch-login.ts";
import { infisicalLab } from "./fixtures/infisical-lab.ts";

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const lasting = (seconds: number) => {
  const token = part({}) + "." + part({ exp: Math.floor(Date.now() / 1000) + seconds }) + ".x";
  return { auth: () => ({ getAccessToken: () => token }) };
};
type Sdk = ReturnType<typeof lasting>;

test("one login serves all questions of one identity, until it fails, runs out or the program ends", async () => {
  const logins = keptLogins<Sdk>(), made: string[] = [];
  let seconds = 86_400, refuse = false;
  const login = (who: string) => async () => {
    made.push(who);
    await new Promise(done => setTimeout(done, 5));
    if (refuse) throw Error("refused");
    return lasting(seconds);
  };
  const ask = (who: string, question: (sdk: Sdk) => Promise<unknown> = async sdk => sdk) => logins.use(who, login(who), question);

  const [a, b, c] = await Promise.all([ask("operator"), ask("operator"), ask("machine")]);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(await ask("operator"), a);
  assert.deepEqual(made.splice(0), ["operator", "machine"]);

  // Infisical refuses a question. The other identity keeps its login.
  await assert.rejects(ask("operator", async () => { throw Error("withdrawn"); }), /withdrawn/);
  assert.notEqual(await ask("operator"), a);
  assert.equal(await ask("machine"), c);
  assert.deepEqual(made.splice(0), ["operator"]);

  // A refused login is not kept.
  await ask("operator", async () => { throw Error("withdrawn"); }).catch(() => {});
  refuse = true;
  await assert.rejects(ask("operator"), /refused/);
  refuse = false;
  seconds = 5;
  await ask("operator");
  assert.deepEqual(made.splice(0), ["operator", "operator"]);

  // The last one ends within seconds.
  seconds = 86_400;
  const fresh = await ask("operator");
  assert.equal(await ask("operator"), fresh);
  assert.deepEqual(made.splice(0), ["operator"]);

  logins.end();
  await ask("operator");
  await ask("operator");
  assert.deepEqual(made, ["operator", "operator"]);
});

// How the repeat could fail: a login withdrawn before its end stops the program; a
// new login that is refused too is tried without end; or another failure, which may
// have had an effect, is repeated.
test("a read goes on after Infisical withdrew the login, and nothing else is repeated", async t => {
  const projectId = "project", at = { projectId, environment: "staging", secretPath: "/services/fixture", secretName: "VALUE" };
  const lab = await infisicalLab(t, projectId, new Map([["VALUE", "synthetic"]]));
  const logins = keptLogins<Awaited<ReturnType<typeof lab.login>>>();
  const ask = () => logins.use("operator", lab.login, sdk => readSecret(sdk, at));
  assert.equal(await ask(), "synthetic");

  // Also when the refusal says nothing.
  for (const body of ['{"message":"Your token has expired"}', ""]) {
    const before = lab.logins();
    lab.withdraw({ status: 401, body });
    assert.deepEqual(await Promise.all([ask(), ask()]), ["synthetic", "synthetic"]);
    assert.equal(lab.logins(), before + 1);
  }

  // The new login is refused as well.
  lab.withdraw();
  lab.requests.length = 0;
  await assert.rejects(logins.use("operator", async () => {
    const sdk = await lab.login();
    lab.withdraw();
    return sdk;
  }, sdk => readSecret(sdk, at)));
  assert.equal(lab.requests.length, 2);

  // A missing right or a failure of the server is not a refused login.
  for (const status of [403, 500]) {
    await ask();
    lab.withdraw({ status, body: '{"message":"[StatusCode=401] refused"}' });
    lab.requests.length = 0;
    await assert.rejects(ask());
    assert.equal(lab.requests.length, 1);
  }
});
