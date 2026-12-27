import QRCode from "qrcode";
import { deviceRunsVerifierApp, verifierAppStore } from "../lib/verifier-device.ts";
import type { VerifyDevice } from "../verification/verify-sheet.tsx";
import { safeVerifierLaunchUrl } from "../wallet/established/very-claim-presentation.tsx";

export async function songScan(raw: unknown, device?: VerifyDevice) {
  // Only the public simulation link. A provider link can contain key material.
  if (raw !== "veros://verify?action=verify" || safeVerifierLaunchUrl(raw) !== raw)
    throw new Error("Invalid simulated scan");
  const screen: VerifyDevice = device ?? (!deviceRunsVerifierApp() ? "desktop"
    : verifierAppStore() === "google" ? "android" : "iphone");
  const qrSrc = screen === "desktop" ? await QRCode.toDataURL(raw, { width: 672, margin: 2 }) : undefined;
  return { device: screen, qrSrc, url: raw };
}
