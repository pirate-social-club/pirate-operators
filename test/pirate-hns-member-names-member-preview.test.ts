import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  buildClaimRequestBody,
  type ClaimResponseDto,
  type HoldingsResponseDto,
  type PreviewQuoteResponse,
  type PreviewSessionResponse,
  type PrimaryHandleResponseDto,
  type ReceivedResponseDto,
} from "../packages/community-names/member-preview-adapter.ts";
import { startMemberPreviewServer } from "../harness/hns-member-names-member-preview-server.ts";

async function fetchJson<T>(
  baseUrl: string,
  path: string,
  options?: { method?: string; member?: string; body?: unknown },
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {};
  if (options?.member) headers["x-preview-member"] = options.member;
  if (options?.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${baseUrl}${path}`, {
    method: options?.method ?? "GET",
    headers,
    ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

function listChildPids(ppid: number): Array<{ pid: number; comm: string }> {
  try {
    const out = execFileSync("ps", ["--ppid", String(ppid), "-o", "pid=,comm="], {
      encoding: "utf8",
    }).trim();
    if (!out) return [];
    return out
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts.length >= 2 && /^\d+$/.test(parts[0]!))
      .map((parts) => ({ pid: Number(parts[0]), comm: parts[1]! }));
  } catch {
    return [];
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("member preview rejects reserved ports 4177 and 4178", async () => {
  await assert.rejects(
    () => startMemberPreviewServer({ port: 4177, autoBuild: false }),
    /reserved/,
  );
  await assert.rejects(
    () => startMemberPreviewServer({ port: 4178, autoBuild: false }),
    /reserved/,
  );
});

test("member preview wires multi-TLD quotes, real free claims, received names, and primary switching/clearing", async () => {
  const preview = await startMemberPreviewServer({ port: 0, autoBuild: false });
  try {
    assert.deepEqual(preview.tlds, ["harbor", "lights"]);

    const htmlRes = await fetch(`${preview.url}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-type") ?? "", /^text\/html/);
    const html = await htmlRes.text();
    const assetPaths = Array.from(html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g), (m) => m[1]!);
    for (const assetPath of assetPaths) {
      const assetRes = await fetch(`${preview.url}${assetPath}`);
      assert.equal(assetRes.status, 200, `expected 200 for ${assetPath}`);
      assert.ok((await assetRes.arrayBuffer()).byteLength > 0);
    }

    const sessionRes = await fetchJson<PreviewSessionResponse>(preview.url, "/api/preview/session");
    assert.equal(sessionRes.status, 200);
    assert.equal(sessionRes.data.activeMemberId, "new-member");
    assert.equal(sessionRes.data.members.length, 2);

    // 1. Multi-TLD quote answers for New member
    const emptyQuote = await fetchJson<PreviewQuoteResponse>(
      preview.url,
      "/api/preview/quote?label=",
      { member: "new-member" },
    );
    assert.equal(emptyQuote.data.answers.harbor?.kind, "empty");
    assert.equal(emptyQuote.data.answers.harbor?.renewal, "0");
    assert.equal(emptyQuote.data.answers.lights?.kind, "empty");
    assert.equal(emptyQuote.data.answers.lights?.renewal, "1");

    const freeQuote = await fetchJson<PreviewQuoteResponse>(
      preview.url,
      "/api/preview/quote?label=stargazer",
      { member: "new-member" },
    );
    assert.equal(freeQuote.data.answers.harbor?.kind, "available");
    assert.equal(freeQuote.data.answers.harbor?.renewal, "0");
    assert.equal(freeQuote.data.answers.lights?.kind, "available");
    assert.equal(freeQuote.data.answers.lights?.renewal, "1");

    const shortDj = await fetchJson<PreviewQuoteResponse>(
      preview.url,
      "/api/preview/quote?label=dj",
      { member: "new-member" },
    );
    assert.equal(shortDj.data.answers.harbor?.kind, "priced");
    assert.equal(shortDj.data.answers.harbor?.price, "100");
    assert.equal(shortDj.data.answers.harbor?.renewal, "200");
    assert.equal(shortDj.data.answers.lights?.kind, "priced");
    assert.equal(shortDj.data.answers.lights?.price, "100");

    const shortWave = await fetchJson<PreviewQuoteResponse>(
      preview.url,
      "/api/preview/quote?label=wave",
      { member: "new-member" },
    );
    assert.equal(shortWave.data.answers.harbor?.kind, "priced");
    assert.equal(shortWave.data.answers.harbor?.price, "25");

    const reservedClub = await fetchJson<PreviewQuoteResponse>(
      preview.url,
      "/api/preview/quote?label=club",
      { member: "new-member" },
    );
    assert.equal(reservedClub.data.answers.harbor?.kind, "reserved");
    assert.equal(reservedClub.data.answers.lights?.kind, "reserved");

    const takenNightowl = await fetchJson<PreviewQuoteResponse>(
      preview.url,
      "/api/preview/quote?label=nightowl",
      { member: "new-member" },
    );
    assert.equal(takenNightowl.data.answers.harbor?.kind, "taken");
    assert.equal(takenNightowl.data.answers.lights?.kind, "available");

    const badEmoji = await fetchJson<PreviewQuoteResponse>(
      preview.url,
      `/api/preview/quote?label=${encodeURIComponent("👨‍👩‍👧")}`,
      { member: "new-member" },
    );
    assert.equal(badEmoji.data.answers.harbor?.kind, "emoji");
    assert.equal(badEmoji.data.answers.lights?.kind, "emoji");

    const invalidNonEmoji = await fetchJson<PreviewQuoteResponse>(
      preview.url,
      `/api/preview/quote?label=${encodeURIComponent("ab!")}`,
      { member: "new-member" },
    );
    assert.equal(invalidNonEmoji.data.answers.harbor?.kind, "invalid");
    assert.equal(invalidNonEmoji.data.answers.lights?.kind, "invalid");

    // 2. New member starts with no primary handle (NameSiteEmpty)
    const initialNewPrimary = await fetchJson<PrimaryHandleResponseDto>(
      preview.url,
      "/api/pirate-names/primary",
      { member: "new-member" },
    );
    assert.equal(initialNewPrimary.data.primary, null);

    // 3. New member executes a real free claim on .harbor
    const claimBody = buildClaimRequestBody({
      tld: "harbor",
      label: "stargazer",
      quote: freeQuote.data.answers.harbor!,
      idempotencyKey: "test-new-member-stargazer-harbor",
      selectAsPrimary: true,
    });
    const claimed = await fetchJson<ClaimResponseDto>(preview.url, "/api/pirate-names/claims", {
      method: "POST",
      member: "new-member",
      body: claimBody,
    });
    assert.equal(claimed.status, 200);
    assert.equal(claimed.data.state, "consumed");
    assert.equal(claimed.data.shownName, "stargazer.harbor");

    const newHoldings = await fetchJson<HoldingsResponseDto>(
      preview.url,
      "/api/pirate-names/holdings",
      { member: "new-member" },
    );
    assert.equal(newHoldings.status, 200);
    assert.equal(newHoldings.data.indexUpToDate, true);
    assert.equal(newHoldings.data.holdings.length, 1);
    assert.equal(newHoldings.data.holdings[0]?.shownName, "stargazer.harbor");
    assert.equal(newHoldings.data.primary?.shownName, "stargazer.harbor");

    // 4. Existing member sees `used` on .harbor and `available` on .lights, plus received gift
    const existingQuote = await fetchJson<PreviewQuoteResponse>(
      preview.url,
      "/api/preview/quote?label=wavecaster",
      { member: "existing-member" },
    );
    assert.equal(existingQuote.data.answers.harbor?.kind, "used");
    assert.equal(existingQuote.data.answers.lights?.kind, "available");

    const existingReceived = await fetchJson<ReceivedResponseDto>(
      preview.url,
      "/api/pirate-names/received",
      { member: "existing-member" },
    );
    assert.equal(existingReceived.status, 200);
    assert.equal(existingReceived.data.items.length, 1);
    assert.equal(existingReceived.data.items[0]?.shownName, "harborbell.harbor");
    assert.equal(existingReceived.data.items[0]?.message, "You received a name");
    assert.equal(existingReceived.data.items[0]?.receivedKind, "gift");

    // 5. Existing member claims a second handle on .lights
    const secondClaimBody = buildClaimRequestBody({
      tld: "lights",
      label: "wavecaster",
      quote: existingQuote.data.answers.lights!,
      idempotencyKey: "test-existing-member-wavecaster-lights",
      selectAsPrimary: true,
    });
    const secondClaim = await fetchJson<ClaimResponseDto>(preview.url, "/api/pirate-names/claims", {
      method: "POST",
      member: "existing-member",
      body: secondClaimBody,
    });
    assert.equal(secondClaim.status, 200);
    assert.equal(secondClaim.data.state, "consumed");
    assert.equal(secondClaim.data.shownName, "wavecaster.lights");

    const existingHoldings = await fetchJson<HoldingsResponseDto>(
      preview.url,
      "/api/pirate-names/holdings",
      { member: "existing-member" },
    );
    const heldNames = existingHoldings.data.holdings.map((h) => h.shownName).sort();
    assert.deepEqual(heldNames, ["harborbell.harbor", "nightowl.harbor", "wavecaster.lights"]);
    // Existing primary (`nightowl.harbor`) is preserved when claiming a second handle.
    assert.equal(existingHoldings.data.primary?.shownName, "nightowl.harbor");

    // 6. Switch primary handle from nightowl.harbor to wavecaster.lights via PUT /api/pirate-names/primary
    const switched = await fetchJson<PrimaryHandleResponseDto>(
      preview.url,
      "/api/pirate-names/primary",
      {
        method: "PUT",
        member: "existing-member",
        body: {
          tld: "lights",
          label: "wavecaster",
          expectedSelectionRevision: existingHoldings.data.selectionRevision,
        },
      },
    );
    assert.equal(switched.status, 200, JSON.stringify(switched.data));
    assert.equal(switched.data.primary?.shownName, "wavecaster.lights");

    // 7. Clear primary via DELETE /api/pirate-names/primary (drives NameSiteEmpty)
    const cleared = await fetchJson<PrimaryHandleResponseDto>(
      preview.url,
      `/api/pirate-names/primary?expectedSelectionRevision=${switched.data.selectionRevision}`,
      {
        method: "DELETE",
        member: "existing-member",
      },
    );
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.primary, null);

    const afterClear = await fetchJson<PrimaryHandleResponseDto>(
      preview.url,
      "/api/pirate-names/primary",
      { member: "existing-member" },
    );
    assert.equal(afterClear.data.primary, null);
  } finally {
    await preview.stop();
  }
  assert.equal(existsSync(preview.stateDir), false);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`CLI server exits cleanly on direct ${signal} with zero residual Anvil processes or miniflare temp dirs`, async () => {
    const isolatedTmpDir = mkdtempSync(join(tmpdir(), `member-preview-test-tmp-${signal.toLowerCase()}-`));
    try {
      const child = spawn(
        process.execPath,
        ["harness/hns-member-names-member-preview-server.ts", "--port=0", "--no-auto-build"],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, TMPDIR: isolatedTmpDir },
        },
      );
      let stdout = "";
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      const started = await new Promise<{ url: string; stateDir: string }>((resolveStart, rejectStart) => {
        const timer = setTimeout(() => rejectStart(new Error(`startup timeout; stderr=${stderr}`)), 30_000);
        child.once("exit", (code, sig) => {
          clearTimeout(timer);
          rejectStart(new Error(`exited early code=${String(code)} sig=${String(sig)} stderr=${stderr}`));
        });
        child.stdout?.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
          for (const line of stdout.split("\n")) {
            if (!line.trim().startsWith("{")) continue;
            try {
              const parsed = JSON.parse(line) as { event?: string; url?: string; stateDir?: string };
              if (parsed.event === "member_preview_started" && parsed.url && parsed.stateDir) {
                clearTimeout(timer);
                resolveStart({ url: parsed.url, stateDir: parsed.stateDir });
                return;
              }
            } catch {}
          }
        });
      });

      const childrenBeforeStop = listChildPids(child.pid!);
      assert.ok(childrenBeforeStop.length > 0, "expected local stack child processes");

      const res = await fetch(`${started.url}/api/preview/session`);
      assert.equal(res.status, 200);

      const exitPromise = once(child, "exit");
      child.kill(signal);
      const [exitCode, exitSignal] = (await Promise.race([
        exitPromise,
        delay(15_000).then(() => {
          child.kill("SIGKILL");
          throw new Error(`timed out waiting for ${signal} shutdown`);
        }),
      ])) as [number | null, NodeJS.Signals | null];

      assert.equal(exitCode, 0, `expected clean exit code 0 on ${signal}, got code=${String(exitCode)} sig=${String(exitSignal)} stderr=${stderr}`);
      assert.equal(exitSignal, null);

      await delay(300);
      for (const proc of childrenBeforeStop) {
        assert.equal(isPidAlive(proc.pid), false, `residual child process survived ${signal}: ${proc.pid} (${proc.comm})`);
      }
      assert.equal(existsSync(started.stateDir), false, `temporary stateDir survived ${signal}: ${started.stateDir}`);
      const leftoverMiniflare = readdirSync(isolatedTmpDir).filter((name) => name.startsWith("miniflare-"));
      assert.deepEqual(leftoverMiniflare, [], `leftover miniflare temp dirs survived ${signal}: ${leftoverMiniflare.join(", ")}`);
    } finally {
      rmSync(isolatedTmpDir, { recursive: true, force: true });
    }
  });
}
