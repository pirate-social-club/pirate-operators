// A song's cover, in the actual built app: real tag reading, drawing and
// uploading, against the explicit HTTP fixture. Ways it can fail the author:
// 1. The picture inside their MP3 is not offered, or cannot be seen before it
//    is posted.
// 2. Their own picture is refused without a reason, or a file that is not a
//    picture is accepted.
// 3. What they chose is not what listeners see.
// 4. Their photo's location is published with it.
// 5. A cover the community will not take stops the song.
// The artist in the MP3 goes the same way, and could be lost on it too.
import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { origin, serveCommunity } from "./community-fixture.ts";
import { noHorizontalOverflow, retainedRelease } from "./community-controls.ts";

/** The picture rule the community's own server sends with its pages. */
const contentSecurityPolicy = "img-src 'self' data: blob:";
const location = "51.5007N 0.1246W";

/** A picture in one color. A JPEG also carries a photo's location. */
async function picture(page: Page, type: "image/png" | "image/jpeg", color: string, width: number, height: number) {
  const url = await page.evaluate(
    ([type, color, width, height]) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d")!;
      context.fillStyle = color;
      context.fillRect(0, 0, width, height);
      return canvas.toDataURL(type);
    },
    [type, color, width, height] as const,
  );
  const bytes = Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
  if (type === "image/png") return bytes;
  const exif = Buffer.from("Exif\0\0" + location, "latin1");
  return Buffer.concat([
    bytes.subarray(0, 2),
    Buffer.from([0xff, 0xe1, 0, exif.length + 2]),
    exif,
    bytes.subarray(2),
  ]);
}
const silence = () => readFile(new URL("./fixtures/owner-ui-silence.mp3", import.meta.url));
function tagged(audio: Buffer, title: string, cover: Buffer) {
  const frame = (id: string, body: Buffer) => {
    const head = Buffer.alloc(10);
    head.write(id);
    head.writeUInt32BE(body.length, 4);
    return Buffer.concat([head, body]);
  };
  const body = Buffer.concat([
    frame("TIT2", Buffer.from("\0" + title, "latin1")),
    frame("TPE1", Buffer.from("\0The Tidewater", "latin1")),
    frame("APIC", Buffer.concat([Buffer.from("\0image/png\0\x03\0", "latin1"), cover])),
  ]);
  const size = [21, 14, 7, 0].map((shift) => (body.length >> shift) & 127);
  return Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, ...size]), body, audio]);
}
const song = (name: string, buffer: Buffer) => ({ name, mimeType: "audio/mpeg", buffer });
async function stems(page: Page) {
  const audio = await silence();
  await page.locator("#song-stem-instrumental").setInputFiles(song("instrumental.mp3", audio));
  await page.locator("#song-stem-vocals").setInputFiles(song("vocals.mp3", audio));
}
/** The size and middle color of a shown picture, once it is shown. */
async function shown(page: Page, selector: string) {
  const image = page.locator(selector);
  await expect(image).toHaveCount(1);
  await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0)).toBe(true);
  return image.evaluate((node: HTMLImageElement) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d")!;
    context.drawImage(node, 0, 0, 1, 1);
    const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
    const color = red! > 200 && blue! < 60 ? "red" : blue! > 200 && red! < 60 ? "blue" : `${red},${green},${blue}`;
    return { width: node.naturalWidth, height: node.naturalHeight, color };
  });
}
const preview = "[data-cover-preview]";
const post = (page: Page) => page.getByRole("button", { name: "Post", exact: true });

async function composer(page: Page) {
  const state = await serveCommunity(page, true, false, true, "strict-origin", {
    loseMasterAck: false,
    contentSecurityPolicy,
    // A live host would start on New post instead of the song form.
    liveHost: false,
  });
  await page.goto(origin + "/#/publish");
  await expect(page.getByRole("button", { name: "Add cover art", exact: true })).toBeVisible();
  return state;
}

test("the picture and artist in an MP3 become the song's, from the composer to the listener", async ({ page }) => {
  const state = await composer(page);
  const cover = await picture(page, "image/png", "red", 1600, 1200);
  await page
    .getByLabel("Upload audio", { exact: true })
    .setInputFiles(song("take-3.mp3", tagged(await silence(), "Harbor Lights", cover)));
  expect(await shown(page, preview)).toEqual({ width: 1000, height: 750, color: "red" });
  await expect(page.locator("#song-track-title")).toHaveValue("Harbor Lights");
  await expect(page.getByLabel("Artist", { exact: true })).toHaveValue("The Tidewater");

  await stems(page);
  await post(page).click();
  await expect(page.locator('[data-posted-song-status="processing"]')).toBeVisible();
  // The cover goes once, and a reload does not send it again.
  const sends = () => state.events.filter(({ path }) => path.endsWith("/artwork")).map(({ method }) => method);
  expect(sends()).toEqual(["PUT"]);
  await page.reload();
  await expect(page.locator('[data-posted-song-status="processing"]')).toBeVisible();
  expect(sends()).toEqual(["PUT"]);

  // Nothing that is signed or sealed names the artist.
  expect(state.reservationRequests[0]!.rawBody).not.toContain("Tidewater");

  state.phase("published");
  const { postId } = (await retainedRelease(page, state.accountId))!;
  for (const [path, image] of [
    ["/#/", `[data-community-post="${postId}"] img`],
    ["/#/songs", "main ul img"],
    [`/#song-${postId}`, "[data-song-player] img"],
  ] as const) {
    await page.goto("about:blank");
    await page.goto(origin + path);
    expect(await shown(page, image), path).toEqual({ width: 1000, height: 750, color: "red" });
    await expect(page.getByText("The Tidewater", { exact: true }).first(), path).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`cover-${image.replace(/\W+/g, "-")}.png`) });
  }
});

for (const [width, height] of [[390, 844], [1280, 900]] as const)
  test(`an author's own picture replaces or removes the cover, and a wrong file says why (${width})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const state = await composer(page);
    const red = await picture(page, "image/png", "red", 400, 400);
    const photo = await picture(page, "image/jpeg", "blue", 900, 600);
    expect(photo.includes(location)).toBe(true);
    const choose = (name: string, mimeType: string, buffer: Buffer) =>
      page.locator("#song-cover").setInputFiles({ name, mimeType, buffer });
    const add = page.getByRole("button", { name: "Add cover art", exact: true });
    const checkLayout = async (name: string) => {
      await noHorizontalOverflow(page);
      await page.screenshot({ path: test.info().outputPath(`${name}-${width}.png`), fullPage: true });
    };
    await checkLayout("no-cover");

    // The button a person presses opens the picture chooser.
    const opened = page.waitForEvent("filechooser");
    await add.click();
    expect((await opened).isMultiple()).toBe(false);

    for (const [name, type, buffer, why] of [
      ["cover.svg", "image/svg+xml", Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), "Choose a JPEG, PNG or WebP image."],
      ["cover.png", "image/png", Buffer.from("<!doctype html>"), "Choose a JPEG, PNG or WebP image."],
      ["cover.png", "image/png", red.subarray(0, 60), "That image didn’t work. Choose another."],
      ["huge.png", "image/png", Buffer.concat([red, Buffer.alloc(10 * 1024 * 1024)]), "Choose an image up to 10 MB."],
    ] as const) {
      await choose(name, type, buffer);
      await expect(page.getByRole("alert").filter({ hasText: why })).toBeVisible();
      await expect(add).toBeVisible();
    }
    await checkLayout("refused-cover");

    // The author's picture outlives a change of recording; the recording's own does not.
    const audio = page.getByLabel("Upload audio", { exact: true });
    await audio.setInputFiles(song("first.mp3", tagged(await silence(), "First", red)));
    expect((await shown(page, preview)).color).toBe("red");
    await page.getByRole("button", { name: "Remove audio" }).click();
    await expect(add).toBeVisible();
    await audio.setInputFiles(song("first.mp3", tagged(await silence(), "First", red)));
    expect((await shown(page, preview)).color).toBe("red");
    await choose("harbor-at-night-from-the-end-of-the-long-pier-2026.jpeg", "image/jpeg", photo);
    await expect(page.getByRole("alert")).toHaveCount(0);
    // The recording's own picture stays up until the chosen one is ready.
    await expect.poll(() => shown(page, preview)).toEqual({ width: 900, height: 600, color: "blue" });
    await audio.setInputFiles(song("second.mp3", tagged(await silence(), "Second", red)));
    await expect(page.getByText("second.mp3", { exact: true })).toBeVisible();
    expect((await shown(page, preview)).color).toBe("blue");
    await checkLayout("own-cover");

    await page.getByRole("button", { name: "Remove cover art", exact: true }).click();
    await expect(add).toBeVisible();
    await expect(page.locator(preview)).toHaveCount(0);
    await choose("harbor.jpeg", "image/jpeg", photo);
    expect((await shown(page, preview)).color).toBe("blue");

    await stems(page);
    await expect(post(page)).toBeEnabled();
    await checkLayout("filled");
    await post(page).click();
    await expect(page.locator('[data-posted-song-status="processing"]')).toBeVisible();
    const kept = state.artwork()!;
    expect(kept.byteLength).toBeGreaterThan(0);
    expect(kept.includes(location)).toBe(false);
  });

test("Post waits while a newly chosen picture is still being prepared", async ({ page }) => {
  const state = await composer(page);
  const red = await picture(page, "image/png", "red", 400, 400);
  const photo = await picture(page, "image/jpeg", "blue", 900, 600);
  await page.getByLabel("Upload audio", { exact: true }).setInputFiles(song("first.mp3", tagged(await silence(), "First", red)));
  await stems(page);
  expect((await shown(page, preview)).color).toBe("red");
  await expect(post(page)).toBeEnabled();
  // Hold the picture's decoding, as a large photo on a slow phone would.
  await page.evaluate(() => {
    const decode = window.createImageBitmap.bind(window);
    window.createImageBitmap = ((source: Blob) =>
      new Promise((resolve) => {
        (window as unknown as { release: () => void }).release = () => {
          window.createImageBitmap = decode;
          resolve(decode(source));
        };
      })) as typeof window.createImageBitmap;
  });
  await page.locator("#song-cover").setInputFiles({ name: "harbor.jpeg", mimeType: "image/jpeg", buffer: photo });
  await expect(post(page)).toBeDisabled();
  await page.evaluate(() => (window as unknown as { release: () => void }).release());
  await expect.poll(async () => (await shown(page, preview)).color).toBe("blue");
  await post(page).click();
  await expect(page.locator('[data-posted-song-status="processing"]')).toBeVisible();
  const sent = await page.evaluate(async (bytes) => {
    const image = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: "image/jpeg" }));
    return [image.width, image.height];
  }, [...state.artwork()!]);
  expect(sent).toEqual([900, 600]);
});

/** Holds the reading of one chosen file until the test ends it, or for good. */
async function holdRead(page: Page, name: string) {
  await page.evaluate((name) => {
    const held: { finish: () => Promise<unknown>; fail: () => void }[] = [];
    let holding = true;
    const slice = File.prototype.slice;
    File.prototype.slice = function (this: File, start?: number, end?: number, type?: string) {
      const part = slice.call(this, start, end, type);
      if (holding && this.name === name) {
        const read = part.arrayBuffer.bind(part);
        part.arrayBuffer = () =>
          new Promise((resolve, reject) => {
            held.push({
              finish: () => read().then(resolve, reject),
              fail: () => reject(new DOMException("gone", "NotReadableError")),
            });
          });
      }
      return part;
    };
    Object.assign(window, {
      heldRead: {
        fail: () => held.splice(0).forEach((read) => read.fail()),
        finish: async () => {
          holding = false;
          await Promise.all(held.splice(0).map((read) => read.finish()));
          // What waited for the read has run by now.
          await new Promise((done) => setTimeout(done, 100));
        },
      },
    });
  }, name);
}
const endRead = (page: Page, how: "fail" | "finish") =>
  page.evaluate((how) => (window as unknown as { heldRead: Record<string, () => unknown> }).heldRead[how]!(), how);

test("Post waits while another recording is being read, and returns when that read fails", async ({ page }) => {
  await composer(page);
  const audio = page.getByLabel("Upload audio", { exact: true });
  await audio.setInputFiles(song("first.mp3", await silence()));
  await stems(page);
  await expect(post(page)).toBeEnabled();
  await holdRead(page, "second.mp3");
  await audio.setInputFiles(song("second.mp3", await silence()));
  await expect(post(page)).toBeDisabled();
  await endRead(page, "fail");
  await expect(page.getByText("Choose the audio file again.")).toBeVisible();
  await expect(post(page)).toBeEnabled();
});

// A file kept in the cloud can stall on a phone and never be read.
for (const [entry, liveHost] of [["Upload audio", false], ["Choose a song file", true]] as const)
  test(`a recording whose read never ends gives way to another one (${entry})`, async ({ page }) => {
    // "Choose a song file" is on a phone's New post screen, where a live host starts.
    if (liveHost) await page.setViewportSize({ width: 390, height: 844 });
    await serveCommunity(page, true, false, true, "strict-origin", {
      loseMasterAck: false,
      contentSecurityPolicy,
      liveHost,
    });
    await page.goto(origin + "/#/publish");
    const first = page.getByLabel(entry, { exact: true });
    await expect(first).toBeAttached();
    await holdRead(page, "stuck.mp3");
    await first.setInputFiles(song("stuck.mp3", await silence()));
    await stems(page);
    await expect(post(page)).toBeDisabled();
    // The form still offers a choice.
    if (!liveHost) await expect(page.getByRole("button", { name: "Add full song", exact: true })).toBeEnabled();
    await page.getByLabel("Upload audio", { exact: true }).setInputFiles(song("second.mp3", await silence()));
    await expect(page.getByText("second.mp3", { exact: true })).toBeVisible();
    await expect(post(page)).toBeEnabled();
  });

test("removing a recording ends the read of the one replacing it", async ({ page }) => {
  await composer(page);
  const audio = page.getByLabel("Upload audio", { exact: true });
  await audio.setInputFiles(song("first.mp3", await silence()));
  await stems(page);
  await holdRead(page, "second.mp3");
  await audio.setInputFiles(song("second.mp3", await silence()));
  await expect(post(page)).toBeDisabled();
  await page.getByRole("button", { name: "Remove audio", exact: true }).click();
  await endRead(page, "finish");
  await expect(page.getByText("second.mp3", { exact: true })).toHaveCount(0);
  await audio.setInputFiles(song("third.mp3", await silence()));
  await expect(page.getByText("third.mp3", { exact: true })).toBeVisible();
  await expect(post(page)).toBeEnabled();
});

test("a song without a cover is posted without one", async ({ page }) => {
  const state = await composer(page);
  await page.getByLabel("Upload audio", { exact: true }).setInputFiles(song("plain.mp3", await silence()));
  await expect(page.locator("#song-track-title")).toHaveValue("plain");
  await stems(page);
  await post(page).click();
  await expect(page.locator('[data-posted-song-status="processing"]')).toBeVisible();
  expect(state.events.some(({ path }) => path.endsWith("/artwork"))).toBe(false);
  state.phase("published");
  const { postId } = (await retainedRelease(page, state.accountId))!;
  await page.goto("about:blank");
  await page.goto(`${origin}/#song-${postId}`);
  await expect(page.locator("[data-song-player]")).toBeVisible();
  await expect(page.locator("[data-song-player] img")).toHaveCount(0);
  expect(state.events.some(({ path }) => path.endsWith("/artwork"))).toBe(false);
});

test("a cover the community will not take can be removed, and the song goes on", async ({ page }) => {
  const state = await composer(page);
  const cover = await picture(page, "image/png", "red", 300, 300);
  await page
    .getByLabel("Upload audio", { exact: true })
    .setInputFiles(song("first.mp3", tagged(await silence(), "First", cover)));
  await shown(page, preview);
  await stems(page);
  state.refuseArtwork("artwork_type_unsupported");
  await post(page).click();
  await expect(page.getByText("That image didn’t work. Choose another.", { exact: true })).toBeVisible();
  // The release is saved; only its cover is still open.
  await expect(page.locator("#song-track-title")).toBeDisabled();
  await page.reload();
  expect((await shown(page, preview)).color).toBe("red");
  state.refuseArtwork(null);
  await page.getByRole("button", { name: "Remove cover art", exact: true }).click();
  await post(page).click();
  await expect(page.locator('[data-posted-song-status="processing"]')).toBeVisible();
  expect(state.reservations()).toBe(1);
  expect(state.artwork()).toBeNull();
  expect((await retainedRelease(page, state.accountId))?.cover).toEqual({ stored: true, name: null });
});
