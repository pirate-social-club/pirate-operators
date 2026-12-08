// Plain, editable testnet pilot Terms and Privacy pages for Web2 communities.
// Served at /terms and /privacy; never hashed or bound into on-chain contracts.

export const web2Terms = `This community is an early testnet pilot offering Study, Karaoke and Dance for practising songs. Practice relies on the community's available allowance and may pause if that allowance or a required service is unavailable. Signing in with your wallet does not authorize spending from your wallet and does not promise money or prizes; rewards apply only when an explicit offer is shown for a song, and identity verification is required only when claiming winnings.

Using Study, Karaoke or Dance lets the community record your results under your wallet address. Study and Karaoke record the song, selected lines, scores or outcomes, and completion time; unfinished Study lessons close privately and earn no reward. Dance publishes a permanent pass or not-passed verdict linked to your wallet address once the community operator reviews your submission, including a fail or a pass whose video you keep private.

Dance recordings are reviewed by hand by the community operator within seven days of upload; an unreviewed recording expires without a verdict. Keeping your Dance video private controls the video only and does not hide the public verdict or affect reward eligibility. You may withdraw a pending Dance submission before the operator decides; once a verdict is published on chain it is permanent. Study and Karaoke records may be corrected or marked invalid by the community publisher.`;

export const web2Privacy = `For Study and Karaoke, your microphone audio goes through the community operator to ElevenLabs for speech recognition, with provider logging enabled. This testnet pilot does not promise end-to-end encryption from the speech provider or zero provider retention. For Dance, your camera video is uploaded to the community operator and processed on the operator's host to mix the song audio and prepare the clip for review.

Raw Study and Karaoke audio is used transiently and is not kept in history downloads. Private Study and Karaoke history (lyrics, recognized words, grades and retries) is held by the operator for up to thirty days and can be downloaded while signed in. Private Dance videos are visible only to you and the reviewing community operator for the seven-day review window (or until withdrawn before review), unless you pass and leave public posting turned on, in which case the rendered video is posted to the community feed.

Published results and Dance verdicts are permanent on chain and exclude private recordings, transcripts and retry history. Using the same wallet address in different communities links their public histories, and changing a display name or handle cannot unlink records that are already public. The operator may keep compact operational records, submission receipts and transaction data beyond thirty days when needed for verification, corrections or recovery.`;

export function web2PolicyPage(path: string): Response | null {
  const text =
    path === "/terms"
      ? web2Terms
      : path === "/privacy"
        ? web2Privacy
        : undefined;
  if (!text) return null;
  return new Response(text, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=300",
    },
  });
}
