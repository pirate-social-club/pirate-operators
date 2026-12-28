import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { siteOrder } from "../services/trivia-publication-order.ts";
import { ownerBridge } from "./fixtures/trivia-owner-bridge.ts";

test("the published song's own rows are enough for a request, an edit and the refusal of an older database",
  { timeout: 120_000 }, async t => {
    const b = await ownerBridge(t);
    b.app.accept(1);
    const { app, server } = b, { installation } = server, { issued } = app.tip();
    let restored: DatabaseSync | undefined;
    t.after(() => restored?.close());
    const reader = () => restored ?? app.reader();
    installation.order = post => siteOrder(reader(), app.community, post);
    installation.publication = (post, order) => order && app.read({ ...order, issued, current: app.configuration(), visible: true, id: post }, reader());
    const path = "/api/trivia/songs/" + app.id;
    const call = (body?: object) => b.dispatch(b.request(app.controller, body, {}, path));

    const { revision, state } = await call();
    assert.equal(state, "none");
    const { changes: _, ...facts } = siteOrder(app.reader(), app.community, app.id)!;
    for (const [key, value] of Object.entries(facts)) assert.equal(value, (app.tip() as unknown as Record<string, unknown>)[key], key);
    const request = randomBytes(16).toString("hex");
    assert.equal((await call({ op: "generate", revision, request, url: b.url })).state, "running");
    await b.wake();
    assert.equal((await call()).linked, true);

    const older = join(installation.connections.root, "older.sqlite");
    app.reader().exec("VACUUM INTO '" + older + "'");
    await app.change({ title: "Another title" });
    app.accept(2);
    const edited = await call();
    assert.notEqual(edited.revision, revision);
    restored = new DatabaseSync(older, { readOnly: true });
    assert.equal((await call()).status, 404);
    restored.close();
    restored = undefined;
    assert.equal((await call()).revision, edited.revision);
  });
