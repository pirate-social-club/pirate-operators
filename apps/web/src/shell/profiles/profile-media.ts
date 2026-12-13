import { createSignal, onCleanup } from "solid-js";
import { artworkType } from "../../../../../packages/community/artwork-image.ts";
import type {
  ProfileImageUpload,
  PublicProfile,
} from "../../../../../packages/community-profile/contracts.ts";

type Slot = "avatar" | "cover";
const limits = { avatar: [512, 512], cover: [1440, 720] } as const;

// As in the song cover picker, check the file itself and redraw it without
// camera metadata. The preview canvas is also the source of the public pixels.
async function prepare(file: File, slot: Slot) {
  if (file.size > 10 * 1024 * 1024) return "Choose an image up to 10 MB.";
  const type = artworkType(
    new Uint8Array(await file.slice(0, 16).arrayBuffer()),
  );
  if (!type) return "Choose a JPEG, PNG or WebP image.";
  const bitmap = await createImageBitmap(file.slice(0, file.size, type));
  try {
    const [width, height] = limits[slot];
    const scale = Math.min(1, width / bitmap.width, height / bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.className = "size-full object-cover";
    const context = canvas.getContext("2d");
    if (!context) throw new Error("canvas_unavailable");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return context;
  } finally {
    bitmap.close();
  }
}

function upload(context: CanvasRenderingContext2D): ProfileImageUpload {
  const { width, height } = context.canvas;
  const { data } = context.getImageData(0, 0, width, height);
  // Full chunks must be multiples of three so padding occurs only at the end.
  const chunk = 3 * 8192;
  let rgbaBase64 = "";
  for (let i = 0; i < data.length; i += chunk)
    rgbaBase64 += btoa(String.fromCharCode(...data.subarray(i, i + chunk)));
  return { publicConsent: true, width, height, rgbaBase64 };
}

function createSlot(slot: Slot, changed: () => void) {
  // Undefined keeps the saved ref. Null explicitly removes it.
  const [draft, setDraft] = createSignal<CanvasRenderingContext2D | null>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  let generation = 0;
  onCleanup(() => generation++);

  function reset(value?: null) {
    generation++;
    setBusy(false);
    setError("");
    setDraft(value);
    changed();
  }

  async function choose(file: File) {
    const current = ++generation;
    changed();
    setBusy(true);
    setError("");
    const result = await prepare(file, slot).catch(
      () => "That image couldn’t be read. Choose another.",
    );
    if (current !== generation) return;
    if (typeof result === "string") setError(result);
    else setDraft(result);
    setBusy(false);
  }

  return { draft, busy, error, choose, reset };
}

export function createProfileMedia(onChange: () => void) {
  const [consent, setConsent] = createSignal(false);
  const changed = () => {
    setConsent(false);
    onChange();
  };
  const avatar = createSlot("avatar", changed);
  const cover = createSlot("cover", changed);
  const selected = () => !!(avatar.draft() || cover.draft());
  const busy = () => avatar.busy() || cover.busy();
  const blocked = () => busy() || (selected() && !consent());

  return {
    avatar,
    cover,
    selected,
    busy,
    consent,
    setConsent,
    blocked,
    reset() {
      avatar.reset();
      cover.reset();
    },
    fields(profile: PublicProfile, available: boolean) {
      if (blocked() || (selected() && !available))
        throw new Error("profile_media_not_ready");
      const nextAvatar = avatar.draft(),
        nextCover = cover.draft();
      return {
        avatarRef: nextAvatar === undefined ? profile.avatarRef : null,
        coverRef: nextCover === undefined ? profile.coverRef : null,
        ...(nextAvatar || nextCover
          ? {
              uploads: {
                ...(nextAvatar && { avatar: upload(nextAvatar) }),
                ...(nextCover && { cover: upload(nextCover) }),
              },
            }
          : {}),
      };
    },
  };
}
