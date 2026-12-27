import assert from "node:assert/strict";
import { base36 } from "multiformats/bases/base36";
import { CID } from "multiformats/cid";
import { identity } from "multiformats/hashes/identity";
import { filebasePinLs } from "./filebase-pin-ls.ts";

export const ipns = CID.createV1(0x72, identity.digest(Uint8Array.from([8, 1, 18, 32, ...Array(32).fill(7)]))).toString(base36);
export const keyLabel = "rehearsal-listener";

export function syntheticProvider(rootCid: string, older: string, label = keyLabel, create = false) {
  let hasKey = !create;
  const calls: string[] = [];
  const pinned = new Set<string>(), writes: string[] = [];
  let target = "/ipfs/" + older, loseReply = false, apply = true;
  const fault = { missingKey: false, unresolved: false, changeAfterWrite: false, targetOnImport: "" };
  // A synthetic provider. Any other address, including the ENS RPC, fails.
  const fetcher: typeof fetch = async input => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, "https://rpc.filebase.io", "unexpected request to " + url.origin);
    const call = url.pathname.replace("/api/v0/", "");
    calls.push(call);
    if (call === "key/list") return Response.json({ Keys: hasKey && !fault.missingKey ? [{ Name: label, Id: ipns }] : [] });
    if (call === "key/gen") {
      assert(!hasKey);
      assert.equal(url.searchParams.get("arg"), label);
      hasKey = true;
      return Response.json({ Name: label, Id: ipns });
    }
    if (call === "pin/ls") return filebasePinLs(url, [...pinned]);
    if (call === "dag/import") {
      pinned.add(rootCid);
      if (fault.targetOnImport) target = "/ipfs/" + fault.targetOnImport;
      return new Response(JSON.stringify({ Root: { Cid: { "/": rootCid }, PinErrorMsg: "" } }) + "\n");
    }
    if (call === "name/resolve") return fault.unresolved
      ? Response.json({ Type: "error", Message: "could not resolve name" }, { status: 500 })
      : Response.json({ Path: target });
    assert.equal(call, "name/publish");
    assert.equal(url.searchParams.get("key"), label);
    writes.push(url.searchParams.get("arg")!);
    if (!loseReply || apply) target = url.searchParams.get("arg")!;
    if (loseReply) {
      loseReply = false;
      throw new Error("lost publish reply");
    }
    const reply = Response.json({ Name: ipns, Value: target });
    if (fault.changeAfterWrite) target = "/ipfs/" + older;
    return reply;
  };
  return { fetcher, calls, writes, importPage(cid: string) { rootCid = cid; }, target: () => target, dropReply: (applied = true) => { loseReply = true; apply = applied; },
    fault, changeTarget: () => { target = "/ipfs/" + older; }, restore: () => { target = "/ipfs/" + rootCid; } };
}
