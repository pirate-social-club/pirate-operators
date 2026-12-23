import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { bytes32, exact, hashJson, object } from "../packages/community/common.ts";
import { createJSON, hash } from "../deploy/linux/backend-state.ts";
import { check, evidence, read, remember, type Context } from "./launch-break-inputs.ts";
import { ensureApprovals, type Group } from "./launch-break-approvals.ts";
import { withBreakJournal } from "./launch-break-journal.ts";
import { bindings, comparisons, windowOpen } from "./launch-break-rules.ts";
import { dispatch, type Records } from "./launch-break-dispatch.ts";

const exists = (file: string) => lstat(file).then(() => true, e => { if (e.code !== "ENOENT") throw e; return false; });

export async function deliver(ctx: Context, records: Records) {
  let stopped = false, early: ReturnType<typeof ensureApprovals> | undefined;
  try { await handOver(ctx, records, (sent, approve) => {
    if (early) return early;
    const own = join(ctx.dir, "approvals-initial"), wait = async (ms: number) => {
      check(!stopped);
      await ctx.io.wait(ms);
      check(!stopped);
    };
    early = (async () => {
      // A deployment that is refused before it is sent gets another commitment
      // the next time. From the moment this file exists, it keeps this one.
      while (!await exists(sent.file)) await wait(500);
      check((await read(sent.file)).commitment === sent.commitment);
      await mkdir(own, { mode: 0o700, recursive: true });
      let guard: Awaited<ReturnType<typeof ensureApprovals>>;
      // The order of the steps in one journal is fixed, so these have their own.
      await withBreakJournal(own, hash(sent.commitment), async journal => { guard = await approve("initial", own, ctx.steps(journal), wait); });
      return guard!;
    })();
    // The step "approvals" reports a failure, after the deployment is recorded.
    early.catch(() => {});
    return early;
  }); } finally {
    stopped = true;
    await early?.catch(() => {});
  }
}

type Approve = (group: Group, at?: string, steps?: Context["step"], wait?: Context["io"]["wait"]) => ReturnType<typeof ensureApprovals>;
/** Starts the approvals for preparing and sealing once, beside the deployment. */
type Beside = (sent: { file: string; commitment: string }, approve: Approve) => ReturnType<typeof ensureApprovals>;

async function handOver(ctx: Context, records: Records, beside: Beside) {
  const { plan: p, path, dir, source, step, io } = ctx;
  const { site: installationId, prefix, accountId, projectId, automationProject, cloudTokenId } = p;
  const { proof, install, reference, tx } = records;
  const stateDir = join(dir, "state"), state = (name: string) => join(stateDir, name + ".json");

  const { profileHash, bundles } = await read(path("profile"));
  const inputsTrust = await source("inputsTrust"), cfg = path("config");
  const packageDir = join(dir, "package", "deployment");
  const target = { accountId, prefix, profileHash: bytes32(profileHash), packageDir, bindingDigest: proof.binding };
  const approvals = (commitment: string): Approve => (group, at = dir, steps = step, wait = ms => io.wait(ms)) => ensureApprovals({
    dir: at, step: steps, group, access: ctx.look,
    target, projectId: automationProject, cloudTokenId, commitment,
    store: () => io.approvals(p), wait,
    paste: (values, digest) => io.paste(p, values, digest),
  });
  const initial = (commitment: string) => beside({ file: state("bootstrap-dispatch"), commitment }, approvals(commitment));
  const { commitment, planDigest, recovering } = await dispatch(ctx, records, initial);
  const early = initial(commitment), approve = approvals(commitment);
  const machine = async (operation: string) => {
    const result = await io.command("launch-managed-login", ["--installation", installationId, operation,
      "--login-project", projectId, "--config", cfg, "--commitment", commitment, "--project", automationProject,
      ...(operation === "init-seal" ? records.custody : [])]);
    if (operation === "init-seal") {
      check(result.ok === true && result.command === operation && result.keyRemoved === true &&
        result.commandProcesses === "stopped" && result.digest === hashJson(await read(state("sealed"))));
    } else {
      check(result.action === operation && result.commitment === commitment && result.targetDigest === hashJson({ ...target, operation }));
      await remember(dir, operation + "-1", { action: operation, commitment, targetDigest: bytes32(result.targetDigest) });
    }
  };

  if (recovering) {
    await early;
    const guard = await approve("recover");
    await step("recover", "repeat", async () => machine("recover"), evidence(path("recover-1")), () => guard("recover"));
  }
  await step("deployment", "repeat", async () => {
    const receipt = await read(state("deployment-verified")), audit = comparisons(dir);
    check(receipt.profileHash === profileHash && receipt.planDigest === planDigest && Array.isArray(bundles));
    for (const [i, kind] of (["publishing", "recognition"] as const).entries()) {
      const worker = object(receipt[kind + "Worker"]);
      audit.compare(kind, "release-contract+checked-package", { name: i ? prefix + "-recognition" : prefix,
        bindings: bindings[kind], bundleSha256: bundles[i] }, "deployment-readback",
        { name: worker.name, bindings: worker.bindings, bundleSha256: worker.bundleSha256 });
    }
    await remember(dir, "deployed-comparisons", { rows: audit.rows });
  }, evidence(state("deployment-verified"), path("deployed-comparisons")));
  io.notice("Deployment verified. See Deploy once and revoke the creation token.");
  await step("approvals", "repeat", async () => { await early; }, evidence(join(dir, "approvals-initial", "break.jsonl")));
  const guard = await early;
  const sealedAlready = () => exists(state("sealed"));
  await step("seal", "recover", async () => {
    windowOpen(await source("terms"));
    // Everything before the seal continues where it stopped. The seal is saved
    // whole or not at all, and signing the same record again gives the same bytes.
    if (!await sealedAlready()) {
      if (!await exists(path("sent-seal"))) await createJSON(dir, "sent-seal", { commitment });
      io.notice("Proving that both databases are empty, preparing them and sealing.");
      await machine("init-seal");
    }
    else io.notice("Already sealed. Verifying the saved packet.");
    const sealed = await read(state("sealed"));
    exact(sealed, ["commitment", "initialized", "record"]);
    check(sealed.commitment === commitment && sealed.initialized === hashJson(await read(state("initialized"))));
    const record = object(sealed.record), verified = io.packet(record, inputsTrust, p.site);
    check(hashJson(verified) === hashJson({ profileHash, generation: 1, credential: reference, transaction: tx }));
    check(hashJson(record.body) === hashJson({ schema: "pirate.linux-web2-managed-service-inputs/1", installationId,
      serviceTrust: await source("serviceTrust"), publisherPolicy: await source("policy"), registration: await read(path("signed-registration")),
      managedProfileHash: profileHash, managedProfileGeneration: 1 }));
  }, evidence(state("initialized"), state("sealed")), async () => {
    // A finished seal needs no approval any more, however late the program goes on.
    if (await sealedAlready()) return;
    await guard("init");
    await guard("seal");
  });
  const packet = await read(state("sealed")), sealDigest = hashJson(packet);
  check(packet.commitment === commitment);
  const receiver = { schema: "pirate.attended-managed-import/1", installationId,
    managedInputsFile: p.state + "/service/service-secrets/managed-inputs.json",
    inputsTrust: { keyId: inputsTrust.keyId, spki: inputsTrust.spki }, planDigest: install.planDigest,
    registrationHash: tx, credential: reference, sealDigest };
  const handback = hashJson(receiver);

  // Nothing reaches the server before the registration service is closed.
  await step("disarm", "repeat", ctx.close, evidence(path("closed")));
  await step("receiver", "repeat", () => remember(dir, "receiver", receiver), evidence(path("receiver")));
  await step("stage", "repeat", async () => {
    // The owner's one press for approval 3 accepts and signs these terms, so they are compared before they reach the page.
    const { limits, validFrom, expiresAt } = await source("terms");
    const packed = object(object(object(object(object(packet.record).body).registration).body).grant);
    check(hashJson({ limits: packed.limits, validFrom: packed.validFrom, expiresAt: packed.expiresAt }) ===
      hashJson({ limits, validFrom, expiresAt }));
    io.notice("The packet's limits and dates match the accepted terms. " + JSON.stringify({ limits, validFrom, expiresAt }));
    const result = await io.host(p, "stage", { receiver, packet });
    check(result.sealDigest === sealDigest && result.admitted === false);
  });
  await step("receipt", "repeat", async () => {
    io.notice("Packet staged. The owner may press Approve once in Turn on publishing. The receipt follows that press.");
    for (;;) {
      const receipt = await io.host(p, "receipt", { receiver, packet });
      if (receipt.error === "install_receipt_unavailable") {
        await io.wait(3000);
        continue;
      }
      check(receipt.commitment === commitment && receipt.handbackDigest === handback && receipt.sealDigest === sealDigest &&
        receipt.recordDigest === hashJson(packet.record) && receipt.credentialDigest === hashJson(reference));
      await remember(stateDir, "delivery", receipt);
      const pending = await io.host(p, "before-approval");
      check(typeof pending.pending === "boolean");
      if (!pending.pending) io.notice("Receipt saved after approval 3.");
      return;
    }
  }, evidence(state("delivery")));
  const active = "web2-publishing-activation";
  await step("activation", "repeat", async () => {
    io.notice("Receipt saved. Waiting for approval 3 and its attachment. Hold approval 4.");
    for (;;) {
      const records = await io.host(p, "activation");
      if (records.waiting === true) {
        await io.wait(3000);
        continue;
      }
      await remember(stateDir, active, object(records.activation));
      await remember(stateDir, active + "-applied", object(records.applied));
      await io.activation(await read(cfg), packet, sealDigest);
      return;
    }
  }, evidence(state(active), state(active + "-applied")));

  const finish = await approve("finish");
  await step("attach", "repeat", async () => machine("attach"), evidence(path("attach-1")), () => finish("attach"));
  await step("health", "repeat", async () => machine("health"), evidence(path("health-1")), () => finish("health"));
  io.notice("Publishing health confirmed. Revoke the creation token. Continue at " +
    (Object.hasOwn(await source("services"), "learning") ? "Approval 4, Turn on Study, Karaoke, and Dance." : "Hand over to the permanent service."));
}
