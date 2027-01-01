import test from "node:test";
import assert from "node:assert/strict";
import { hashJson } from "../packages/community/common.ts";
import { curatedDatabases, readOnlyRemoteDb } from "../harness/curated-state.ts";
import { assertRetainedPublishedState } from "../harness/published-state.ts";

test("the remote database reader sends one SELECT to an admitted database and nothing else", async (t) => {
  const calls: { url: string; body: unknown }[] = [];
  let answer: () => Response = () =>
    Response.json({
      success: true,
      result: [{ success: true, results: [{ n: 2 }, { n: 1 }] }],
    });
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    assert.equal(init?.redirect, "manual");
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return answer();
  });
  const admitted = "08a4c22cf52e2ecae883e36f80a33f4a";
  for (const [account, database] of [
    ["b".repeat(32), curatedDatabases.managed],
    [admitted, "00000000-0000-0000-0000-000000000000"],
  ])
    assert.throws(
      () => readOnlyRemoteDb("fixture-token", account!, database!),
      /curated_database_scope_changed/,
    );
  const db = readOnlyRemoteDb(
    "fixture-token",
    admitted,
    curatedDatabases.managed,
  );
  for (const sql of [
    "DELETE FROM fixture",
    "PRAGMA table_list",
    "SELECT 1; DELETE FROM fixture",
  ])
    assert.throws(() => db.prepare(sql), /curated_inspection_read_only/);
  assert.equal(calls.length, 0);

  const read = db.prepare("SELECT n FROM fixture WHERE n<?").bind(3);
  assert.deepEqual((await read.all()).results, [{ n: 2 }, { n: 1 }]);
  assert.deepEqual(await read.first(), { n: 2 });
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.ok(call.url.endsWith(`/d1/database/${curatedDatabases.managed}/query`));
    assert.deepEqual(call.body, {
      sql: "SELECT n FROM fixture WHERE n<?",
      params: [3],
    });
  }
  for (const broken of [
    () => new Response("fixture", { status: 500 }),
    () => Response.json({ success: false, result: [] }),
    () => Response.json({ success: true, result: [{ success: false }] }),
  ]) {
    answer = broken;
    await assert.rejects(read.all(), /curated_inspection_unavailable/);
  }
});

test("learner account additions preserve the original published account and all other retained data", () => {
  const original = {
    account_id: "original",
    author_id: "original-author",
    created_at: 1,
  };
  const added = {
    account_id: "test-learner",
    author_id: "test-author",
    created_at: 2,
  };
  const spending = [{ scope: "publication", spent: "5", reserved: "2" }];
  const binding = {
    binding_id: "original-binding",
    account_id: "original",
    wallet: "original-wallet",
  };
  const extraBinding = {
    binding_id: "test-binding",
    account_id: "test-learner",
    wallet: "test-wallet",
  };
  const snapshot = (
    accounts: (typeof original)[],
    budgets = spending,
    bindings = [binding],
  ) => ({
    rows: {
      community_accounts: accounts,
      credential_bindings: bindings,
      spending_budgets: budgets,
    },
    summary: {
      community_accounts: {
        count: accounts.length,
        sha256: hashJson(accounts),
      },
      credential_bindings: {
        count: bindings.length,
        sha256: hashJson(bindings),
      },
      spending_budgets: { count: budgets.length, sha256: hashJson(budgets) },
    },
  });
  const baseline = snapshot([original]).summary;
  assertRetainedPublishedState(
    snapshot([original, added], spending, [binding, extraBinding]),
    baseline,
    "application",
  );
  assert.throws(
    () =>
      assertRetainedPublishedState(
        snapshot([original, added], spending, [
          { ...binding, wallet: "changed" },
          extraBinding,
        ]),
        baseline,
        "application",
      ),
    /published_state_changed/,
  );
  assertRetainedPublishedState(snapshot([original]), baseline, "application");
  assertRetainedPublishedState(
    snapshot([original, added]),
    baseline,
    "application",
  );
  assert.throws(
    () =>
      assertRetainedPublishedState(snapshot([added]), baseline, "application"),
    /published_state_changed/,
  );
  assert.throws(
    () =>
      assertRetainedPublishedState(
        snapshot([{ ...original, author_id: "changed" }, added]),
        baseline,
        "application",
      ),
    /published_state_changed/,
  );
  assert.throws(
    () =>
      assertRetainedPublishedState(
        snapshot([original, added], [{ ...spending[0]!, spent: "0" }]),
        baseline,
        "application",
      ),
    /published_state_changed/,
  );
  assert.throws(
    () =>
      assertRetainedPublishedState(
        snapshot([original, added]),
        baseline,
        "managed",
      ),
    /published_state_changed/,
  );
});
