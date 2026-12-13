import { createSignal } from "solid-js";
import { artworkType } from "../../../packages/community/artwork-image.ts";
import { imageLimits, type CommunityIdentity } from "../../../packages/community-setup/community-images.ts";
import {
  COMMUNITY_IMAGE_MAX_BYTES,
  NameImagesPage,
  type CommunityImageError,
  type CommunityImageKind,
} from "./setup/community-images.tsx";

// As in the song composer, redraw the image to discard the source file and
// camera metadata. Shrink noisy images until they fit the paired JSON request.
async function redraw(kind: CommunityImageKind, source: Blob) {
  const image = await createImageBitmap(source);
  try {
    const { edge, encoded } = imageLimits[kind];
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    for (let size = edge; size >= 64; size = Math.floor(size * 0.75)) {
      const scale = Math.min(1, size / Math.max(image.width, image.height));
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.88, 0.72]) {
        const url = canvas.toDataURL("image/jpeg", quality);
        if (!url.startsWith(prefix)) return;
        if (url.length <= prefix.length + encoded) return url.slice(prefix.length);
      }
    }
  } finally {
    image.close();
  }
}

const prefix = "data:image/jpeg;base64,";

export function CommunityNameStep(props: {
  saved?: CommunityIdentity;
  previousName: string;
  busy: boolean;
  onSave: (identity: CommunityIdentity) => void;
}) {
  const [name, setName] = createSignal(props.saved?.name ?? props.previousName);
  const [nameError, setNameError] = createSignal<"empty" | "long">();
  const [error, setError] = createSignal<{ kind: CommunityImageKind; reason: CommunityImageError }>();
  const [images, setImages] = createSignal<Partial<Record<CommunityImageKind, string>>>({
    avatar: props.saved?.images?.avatar,
    cover: props.saved?.images?.cover,
  });
  const [publish, setPublish] = createSignal(Boolean(props.saved?.images));
  const [reading, setReading] = createSignal(0);
  const pending = { avatar: 0, cover: 0 };
  const hasImages = () => Boolean(images().avatar || images().cover);
  const disabled = () => props.busy || reading() > 0 || (hasImages() && !publish());

  function change(kind: CommunityImageKind, value?: string) {
    pending[kind]++;
    setError(undefined);
    setImages((current) => ({ ...current, [kind]: value }));
    setPublish(false);
  }
  async function choose(kind: CommunityImageKind, file: File) {
    if (props.busy) return;
    const request = ++pending[kind];
    const refuse = (reason: CommunityImageError) => {
      if (request === pending[kind]) setError({ kind, reason });
    };
    if (file.size > COMMUNITY_IMAGE_MAX_BYTES) return refuse("size");
    setReading((count) => count + 1);
    try {
      const type = artworkType(new Uint8Array(await file.slice(0, 16).arrayBuffer()));
      if (!type || (file.type && file.type !== type)) return refuse("type");
      const value = await redraw(kind, file.slice(0, file.size, type));
      if (!value) return refuse("unreadable");
      if (request === pending[kind]) change(kind, value);
    } catch {
      refuse("unreadable");
    } finally {
      setReading((count) => count - 1);
    }
  }
  function save() {
    if (disabled()) return;
    const value = name().trim();
    if (!value || value.length > 63) return setNameError(value ? "long" : "empty");
    props.onSave(hasImages() ? { name: value, images: { ...images(), publish: true } } : { name: value });
  }
  return (
    <NameImagesPage
      value={name()}
      error={nameError()}
      busy={props.busy}
      disabled={disabled()}
      onInput={(value) => {
        setName(value);
        setNameError(undefined);
      }}
      onContinue={save}
      images={{
        avatarSrc: images().avatar ? prefix + images().avatar : undefined,
        coverSrc: images().cover ? prefix + images().cover : undefined,
        onChoose: choose,
        onRemove: (kind) => {
          if (!props.busy) change(kind);
        },
        error: error(),
      }}
      consent={
        hasImages()
          ? {
              checked: publish(),
              onChange: setPublish,
            }
          : undefined
      }
    />
  );
}
