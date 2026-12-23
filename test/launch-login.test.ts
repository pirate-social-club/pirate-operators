// The setup program keeps its logins. How that could fail: questions at the same
// time log in several times; a login that is about to end, was withdrawn or never
// succeeded is used again; one identity gets the login of the other; or a login
// stays after the program has finished.
import assert from "node:assert/strict";
import test from "node:test";
import { keptLogins } from "../harness/launch-login.ts";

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
