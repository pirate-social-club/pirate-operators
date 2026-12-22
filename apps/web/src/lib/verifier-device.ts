/**
 * Whether this device can run the Very app: a phone or tablet on iOS, iPadOS or
 * Android. Every palm scan asks this before it follows an app link. Anywhere
 * else the system answers an app link with a prompt about an unknown program,
 * so a computer only ever shows the QR code.
 *
 * This is about the device, never the layout: a narrow window or a touch screen
 * on a computer is still a computer. iPadOS Safari calls itself a Mac, and only
 * its touch points tell the two apart. An unrecognised device is a computer.
 */
export function deviceRunsVerifierApp(): boolean {
  if (typeof navigator === "undefined") return false;
  const agent = navigator.userAgent;
  return (
    /Android|iPhone|iPad|iPod/.test(agent) ||
    (agent.includes("Macintosh") && navigator.maxTouchPoints > 1)
  );
}
