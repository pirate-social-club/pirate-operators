// Plain, editable test network pilot Terms and Privacy pages for Web2 communities.
// Served at /terms and /privacy; never hashed or bound into on-chain contracts.

const videoTerms = `When you post a video, anyone can watch it and hear its original audio. The record of the post is public and permanent, and copies of the video and its audio can remain after you remove it. A Dance video is posted only if you choose to post it and it passes; the Dance verdict is public either way.`;

// The isolate marks keep the Arabic right to left inside a plain text page.
const videoTermsArabic = `\u2067عند نشر فيديو، يمكن لأي شخص مشاهدته وسماع صوته الأصلي. سجل النشر علني ودائم، وقد تبقى نسخ من الفيديو وصوته بعد إزالته. لا يُنشر فيديو الرقص إلا إذا اخترت نشره واجتاز المراجعة، أما نتيجة مراجعة الرقص فهي علنية في الحالتين.\u2069`;

export const web2Terms = `This community is an early pilot on a test network, offering Study, Karaoke and Dance for practising songs. Practice relies on the community's available allowance and may pause if that allowance or a required service is unavailable. Signing in does not authorize any payment and does not promise money or prizes; rewards apply only when an explicit offer is shown for a song, and identity verification is required only when claiming winnings.

Using Study, Karaoke or Dance lets the community record your results under your account. Study and Karaoke results stay with the community and record the song, selected lines, scores or outcomes, and completion time; unfinished Study lessons close privately and earn no reward. Dance publishes a public, permanent pass or not-passed verdict linked to your account once the community operator reviews your submission, including a fail or a pass whose video you keep private.

Dance recordings are reviewed by hand by the community operator within seven days of upload; an unreviewed recording expires without a verdict. Keeping your Dance video private controls the video only and does not hide the public verdict or affect reward eligibility. You may withdraw a pending Dance submission before the operator decides; once the operator decides, the Dance verdict is public and permanent.

${videoTerms}

${videoTermsArabic}`;

export const web2Privacy = `For Study and Karaoke, your microphone audio goes through the community operator to ElevenLabs for speech recognition, with provider logging enabled. This pilot runs on a test network and does not promise end-to-end encryption from the speech provider or zero provider retention. For Dance, your camera video is uploaded to the community operator and processed on the operator's host to mix the song audio and prepare the clip for review.

Raw Study and Karaoke audio is used transiently and is not kept in history downloads. Study and Karaoke results and private history (lyrics, recognized words, grades and retries) stay with the community; private history is held by the operator for up to thirty days and can be downloaded while signed in. Private Dance videos are visible only to you and the reviewing community operator for the seven-day review window (or until withdrawn before review), unless you pass and leave public posting turned on, in which case the rendered video is posted to the community feed.

When a reviewer decides about your dance, the result is public and stays. It shows your wallet address, the song, the part you danced, the time, and whether you passed. This is also true when you did not pass. It does not include private recordings, transcripts or retry history.

Your clip is private while it is reviewed. It can be viewed for up to seven days, or until the reviewer decides, and is then deleted. It is published only if you turn on "Post if it passes" and you pass. Then anyone can see it, and copies can remain after you remove it.

Using the same account in different communities links their public histories, and changing a display name or handle cannot unlink records that are already public. The operator may keep compact operational records, submission receipts and transaction data beyond thirty days when needed for verification or recovery.`;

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
