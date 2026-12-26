import { toast } from "../../design-system.ts";
import { songPageText } from "../song-page-locale.ts";

/** What Share needs from the browser; `navigator` provides it where it exists. */
export interface ShareCapabilities {
  readonly share?: (data: ShareData) => Promise<void>;
  readonly clipboard?: { readonly writeText: (text: string) => Promise<void> };
}

/**
 * Shares the community's address: the platform share sheet where the browser
 * has one, otherwise the clipboard with a confirmation. A share the viewer
 * dismisses is not an error and says nothing.
 */
export async function shareCommunityLink(
  url: string,
  title: string,
  nav: ShareCapabilities = globalThis.navigator,
  words = { copied: songPageText("linkCopied"), failed: songPageText("copyFailed") },
): Promise<"shared" | "copied" | "dismissed" | "failed"> {
  if (nav.share !== undefined) {
    try {
      await nav.share({ title, url });
      return "shared";
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError")
        return "dismissed";
      // A refused share (no user activation, unsupported data) still has the clipboard.
    }
  }
  try {
    if (nav.clipboard === undefined) throw new Error("clipboard unavailable");
    await nav.clipboard.writeText(url);
    toast.success(words.copied);
    return "copied";
  } catch {
    toast.error(words.failed);
    return "failed";
  }
}

/**
 * Opens the community's own page for reports. That page knows nothing of
 * this one, so what is reported goes along as a copied address. Both start
 * in the same tap: Safari blocks a page that opens after a wait. The copy
 * comes first, because a page that has lost the focus may not copy.
 */
export async function reportContent(reportUrl: string, address: string) {
  const copy = async () => navigator.clipboard.writeText(address);
  const copied = copy();
  window.open(reportUrl, "_blank", "noopener,noreferrer");
  try {
    await copied;
    toast.success(songPageText("linkCopied"));
  } catch {
    toast.error(songPageText("copyFailed"));
  }
}
