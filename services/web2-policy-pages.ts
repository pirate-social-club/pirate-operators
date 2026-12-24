// Plain, editable test network pilot Terms and Privacy pages for Web2 communities.
// Served at /terms and /privacy; never hashed or bound into on-chain contracts.

const videoTerms = `When you post a video, anyone can watch it and hear the song in it; the sound your device recorded is not used. The record of the post is public and permanent, and copies of the video and its audio can remain after you remove it. A Dance video that passes is posted unless you switch that off before the operator decides; the Dance verdict is public either way.`;

const resultTerms = `Finished Study and Karaoke results are public: anyone can look them up by your account address and see the song, the time and how you did on each line. The words that were heard and your audio are not public. A Study lesson you have not finished and a Karaoke take that broke off are not shown.`;

// The isolate marks keep the Arabic right to left inside a plain text page.
const resultTermsArabic = `\u2067نتائج Study وKaraoke المكتملة علنية: يمكن لأي شخص البحث عنها بعنوان حسابك ورؤية الأغنية والوقت ونتيجتك في كل سطر. أما الكلمات التي سُمعت وصوتك فليست علنية. ولا يظهر درس Study لم تكمله ولا أداء Karaoke انقطع.\u2069`;

const videoTermsArabic = `\u2067عند نشر فيديو، يمكن لأي شخص مشاهدته وسماع الأغنية فيه، ولا يُستخدم الصوت الذي سجّله جهازك. سجل النشر علني ودائم، وقد تبقى نسخ من الفيديو وصوته بعد إزالته. يُنشر فيديو الرقص إذا اجتاز المراجعة، إلا إذا أوقفت نشره قبل قرار المشغّل، أما نتيجة مراجعة الرقص فهي علنية في الحالتين.\u2069`;

export const web2Terms = `This community is an early pilot on a test network, offering Study, Karaoke and Dance for practising songs. Practice relies on the community's available allowance and may pause if that allowance or a required service is unavailable. Signing in does not authorize any payment and does not promise money or prizes; rewards apply only when an explicit offer is shown for a song, and identity verification is required only when claiming winnings.

Using Study, Karaoke or Dance lets the community record your results under your account. ${resultTerms} An unfinished Study lesson earns no reward. Dance publishes a public, permanent pass or not-passed verdict linked to your account once the community operator reviews your submission, including a fail or a pass whose video you keep private.

Dance recordings are reviewed by hand by the community operator within seven days of upload; an unreviewed recording expires without a verdict. Keeping your Dance video private controls the video only and does not hide the public verdict or affect reward eligibility. You may withdraw a pending Dance submission before the operator decides; once the operator decides, the Dance verdict is public and permanent.

${videoTerms}

${resultTermsArabic}

${videoTermsArabic}`;

export const web2Privacy = `For Study and Karaoke, your microphone audio goes through the community operator to ElevenLabs for speech recognition, with provider logging enabled. This pilot runs on a test network and does not promise end-to-end encryption from the speech provider or zero provider retention. For Dance, your camera video with its sound is uploaded to the community operator and processed on the operator's host, which puts the song in place of that sound and prepares the clip for review.

Raw Study and Karaoke audio is used transiently and is not kept in history downloads. When you finish a Study lesson or a Karaoke take, its result is public under your wallet address: the song, the time and how you did on each line, in Study on each try. The lyrics, the words that were heard and your audio are not in it. A lesson you have not finished and a take that broke off are not shown.

Your own history has the lyrics, the words that were heard, grades and retries. The operator holds it for about thirty days after the lesson or take ends, and only you can download it while signed in. A public Study result goes away with that history; a public Karaoke result stays.

When a reviewer decides about your dance, the result is public and stays. It shows your wallet address, the song, the part you danced, the time, and whether you passed. This is also true when you did not pass. It does not include private recordings, transcripts or retry history.

Your clip is private while it is reviewed. Only you and the reviewing community operator can view it, for up to seven days, or until the reviewer decides or you withdraw it. The files are deleted from the operator's server about seven days after upload, also when the review ends sooner. If you pass, the video is posted to the community feed unless you switch off "Post if it passes" before the reviewer decides. Then anyone can see it, and copies can remain after you remove it.

Using the same account in different communities links their public histories, and changing a display name or handle cannot unlink records that are already public. The operator keeps public Karaoke and Dance results, compact operational records, submission receipts and transaction data beyond thirty days for verification and recovery.`;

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
