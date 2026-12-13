// Serialized into Chromium. Generated initials are decorative, so axe does
// not measure their contrast. Check the actual theme and palette colors.
export function avatarContrast() {
  const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Cannot measure avatar colors");
  const luminance = () => {
    const channels = ctx.getImageData(0, 0, 1, 1).data;
    if (channels[3] !== 255) throw new Error("Missing opaque avatar background");
    const [r, g, b] = Array.from(channels, (c) => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const paint = (color) => {
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
  };
  const ratios = [];
  for (const el of document.querySelectorAll("#storybook-root [data-initials]")) {
    if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
    const glyph = getComputedStyle(el, "::before");
    if (!el.dataset.initials || glyph.content !== JSON.stringify(el.dataset.initials) ||
        el.getAttribute("aria-hidden") !== "true" || !el.clientWidth || !el.clientHeight)
      throw new Error("Missing or nondecorative avatar initials");
    const image = el.closest('[role="img"]');
    if (!image?.getAttribute("aria-label")) throw new Error("Avatar has no accessible name");
    ctx.clearRect(0, 0, 1, 1);
    paint(getComputedStyle(image).backgroundColor);
    paint(getComputedStyle(el).backgroundColor);
    paint(glyph.backgroundColor);
    const background = luminance();
    paint(glyph.color);
    const foreground = luminance();
    ratios.push((Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05));
  }
  return ratios;
}
