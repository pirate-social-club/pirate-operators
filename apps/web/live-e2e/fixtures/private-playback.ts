// Playwright serves these two directives on the built app. The Linux entry
// test checks both against its actual installed document responses.
export const gatewayOrigin = "https://playback.invalid:8443";
export const gatewayUrl = gatewayOrigin + "/media";
export const playbackDirectives = [
  "media-src 'self' blob: https://gateway.pinata.cloud " + gatewayOrigin,
  "connect-src 'self' https://*.megaeth.com " + gatewayOrigin,
];
