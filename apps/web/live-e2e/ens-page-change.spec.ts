import { test, expect } from "@playwright/test";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

// An open tab can resolve each later file against a different root. Never
// assume the player was cached or serve the new module under its old URL.
test("an unopened player recovers across both ENS switches and a change of address", async ({ browser }, info) => {
  test.setTimeout(120_000);
  const origin = "https://community.invalid", name = "https://community-test.eth";
  const communityId = "0x" + "2".repeat(64), postId = "0x" + "3".repeat(64), authorId = "0x" + "4".repeat(64);
  const root = info.outputPath("pages");
  // Give the two compiled clients different chunk names before packing.
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { buildListenerClient } from "./scripts/build-listener.ts";
    import { packListenerSite } from "./scripts/lib/listener-site.ts";
    import { mkdir } from "node:fs/promises";
    const [, root, canonicalOrigin, expectedCommunityId] = process.argv;
    const client = await buildListenerClient(root + "/client");
    for (const version of ["a", "b"]) {
      const outDir = root + "/" + version;
      await mkdir(outDir);
      const assets = new Map();
      const rename = path => path.replaceAll("song-player-", "song-player-" + version + "-");
      for (const [path, bytes] of client.assets)
        assets.set(rename(path), path.endsWith(".js") ? Buffer.from(rename(bytes.toString())) : bytes);
      await packListenerSite({ outDir, version, sourceCommit: version.repeat(40), sourceTreeDirty: false,
        config: { schema: "pirate.listener-entrance-config/1", canonicalOrigin, expectedCommunityId },
        client: { ...client, assets } });
    }
  `, root, origin, communityId]);
  const song = {
    manifest: { schema: "pirate.community-post/4", postId, authorId, title: "Opening Tune", language: "en", rating: "general" },
    audioUrl: `/api/public/posts/${postId}/audio`, transactionHash: "0x" + "5".repeat(64),
  };
  let selected = "a", address = "first";
  async function open() {
    const tab = await browser.newPage();
    const chunks: string[] = [], reads: string[] = [];
    await tab.route("**/*", async route => {
      const url = new URL(route.request().url()), path = url.pathname;
      if (url.origin === name) {
        if (path.includes("/song-player-")) chunks.push(path);
        const output = join(root, selected, "site", path === "/" ? "index.html" : path);
        const body = await readFile(output).catch(() => null);
        return body ? route.fulfill({ body, contentType: path.endsWith(".js") ? "application/javascript" :
          path.endsWith(".css") ? "text/css" : "text/html" }) : route.fulfill({ status: 404 });
      }
      expect(url.origin).toBe(origin);
      expect(route.request().method()).toBe("GET");
      reads.push(address);
      const json = path === "/.well-known/pirate-client.json"
        ? { schema: "pirate.community-client-config/1", communityId, canonicalOrigin: origin, apiBase: "/api",
          protocolVersions: [1], defaultLanguage: "en", supportedLanguages: ["en"], mirrors: [] }
        : path === "/api/public/community" ? { communityId, name: "Community at " + address, description: "", lang: "en", dir: "ltr", revision: 1, posts: [] }
        : path === "/api/feed" ? { schema: "pirate.community-feed/1", communityId, posts: [] }
        : path === "/api/public/posts/" + postId ? song
        : path === "/api/public/authors" ? { schema: "pirate.community-profile-list/1", communityId, profiles: [] } : undefined;
      return route.fulfill({ status: json ? 200 : 404, json, headers: { "Access-Control-Allow-Origin": name } });
    });
    await tab.goto(name);
    await expect(tab.getByText("No posts in this community yet.")).toBeVisible();
    await expect(tab).toHaveTitle("Community at " + address);
    expect(chunks).toEqual([]);
    expect(reads).toContain(address);
    return { tab, chunks };
  }
  let old = await open();
  address = "moved";
  const moved = await open();
  expect(moved.tab.url()).toBe(name + "/");
  await moved.tab.close();
  for (const next of ["b", "a"]) {
    const before = selected;
    selected = next;
    const fresh = await open();
    const url = name + "/#song-" + postId;
    await old.tab.goto(url);
    await expect(old.tab.getByText("Couldn’t load the player.")).toBeVisible();
    expect(old.chunks).toHaveLength(1);
    expect(old.chunks[0]).toContain("/song-player-" + before + "-");
    await old.tab.getByRole("button", { name: "Try again" }).click();
    await expect(old.tab.getByRole("button", { name: "Play Opening Tune" })).toBeVisible();
    expect(old.chunks.at(-1)).toContain("/song-player-" + next + "-");
    expect(old.tab.url()).toBe(url);
    await old.tab.close();
    old = fresh;
  }
  await old.tab.close();
});
