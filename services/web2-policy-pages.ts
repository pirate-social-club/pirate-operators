// Plain, editable test network pilot Terms and Privacy pages for Web2 communities.
// Served at /terms and /privacy; never hashed or bound into on-chain contracts.

const videoTerms = `When you post a video, anyone can watch it and hear the song in it; the sound your device recorded is not used. The record of the post is public and permanent, and copies of the video and its audio can remain after you remove it. A Dance video that passes is posted unless you switch that off before the operator decides; the Dance verdict is public either way.`;

const resultTerms = `Finished Study and Karaoke results are public: anyone can look them up by your account address and see the song, the time and how you did on each line. They and Dance verdicts are also readable as public lists without naming an address, and the song leaderboard shows signed-in members display names with streaks. The words that were heard and your audio are not public. A Study lesson you have not finished and a Karaoke take that broke off are not shown.`;

// The isolate marks keep the Arabic right to left inside a plain text page.
const resultTermsArabic = `\u2067نتائج Study وKaraoke المكتملة علنية: يمكن لأي شخص البحث عنها بعنوان حسابك ورؤية الأغنية والوقت ونتيجتك في كل سطر. كما يمكن قراءتها وقراءة نتائج مراجعة الرقص كقوائم علنية من دون ذكر عنوان، وتعرض لوحة الصدارة للأغنية للأعضاء المسجّلين أسماء العرض مع سلاسل الأيام. أما الكلمات التي سُمعت وصوتك فليست علنية. ولا يظهر درس Study لم تكمله ولا أداء Karaoke انقطع.\u2069`;

const videoTermsArabic = `\u2067عند نشر فيديو، يمكن لأي شخص مشاهدته وسماع الأغنية فيه، ولا يُستخدم الصوت الذي سجّله جهازك. سجل النشر علني ودائم، وقد تبقى نسخ من الفيديو وصوته بعد إزالته. يُنشر فيديو الرقص إذا اجتاز المراجعة، إلا إذا أوقفت نشره قبل قرار المشغّل، أما نتيجة مراجعة الرقص فهي علنية في الحالتين.\u2069`;

const participationTerms = `To vote, comment or reply on a song, where the community has opened this, you must prove you're a unique human by scanning your palm in the Very.org app. After your first vote or comment is saved, this account does not need to scan again to vote or comment in this community. Claiming winnings has its own check. Reading comments and writing in a Live chat need no scan.

Anyone can read the comments and see the vote totals. While voting and commenting are open, you can delete your own comments unless your account is blocked, and the community owner can remove comments. The owner can also block accounts. Anyone can watch a Live and its replay, which is available for up to 72 hours from the start of the Live.`;

// Each paragraph has its own isolate marks: an isolate ends with its paragraph.
const participationTermsArabic = `\u2067للتصويت على أغنية أو التعليق عليها أو الرد على تعليق، إذا أتاح المجتمع ذلك، عليك إثبات أنك إنسان فريد بمسح راحة يدك في تطبيق Very.org. بعد حفظ أول تصويت أو تعليق لك، لا يحتاج هذا الحساب إلى المسح مرة أخرى للتصويت أو التعليق في هذا المجتمع. وللمطالبة بالجوائز تحقّق خاص بها. ولا تحتاج قراءة التعليقات ولا الكتابة في دردشة البث المباشر إلى مسح.\u2069

\u2067يمكن لأي شخص قراءة التعليقات ورؤية نتيجة التصويت. ما دام التصويت والتعليق متاحين، يمكنك حذف تعليقاتك إلا إذا كان حسابك محظورًا، ويمكن لمالك المجتمع إزالة التعليقات. ويمكن للمالك أيضًا حظر الحسابات. ويمكن لأي شخص مشاهدة البث المباشر وإعادة البث، وهي متاحة لمدة تصل إلى 72 ساعة من بداية البث.\u2069`;

const privacyArabic = `\u2067في Study وKaraoke، يمر صوت ميكروفونك عبر مشغّل المجتمع إلى ElevenLabs للتعرّف على الكلام، مع تفعيل السجلات لدى مقدّم الخدمة. تعمل هذه النسخة التجريبية على شبكة اختبار، ولا تعد بتشفير تام بين الطرفين من مقدّم خدمة الكلام ولا بعدم احتفاظه بأي بيانات. أما في الرقص، فيُرفع فيديو الكاميرا مع صوته إلى مشغّل المجتمع ويُعالَج على خادم المشغّل، الذي يضع الأغنية مكان ذلك الصوت ويجهّز المقطع للمراجعة.\u2069

\u2067تُرسل الرسائل الصوتية الموجهة إلى بوت Telegram أيضًا إلى ElevenLabs مع تفعيل السجلات لدى مقدّم الخدمة، ويحتفظ Telegram بنسخته الخاصة في المحادثة. لا يحفظ الموقع الصوت الخام: يمسح مرجع الملف في Telegram بعد التقييم أو بعد 24 ساعة، ويغلق الدرس المفتوح بعد 30 يومًا، ويزيل سجل دروس Telegram بعد نحو 30 يومًا من انتهاء الدرس.\u2069

\u2067يُستخدم صوت Study وKaraoke الخام مؤقتًا ولا يُحفظ في ملفات السجل التي يمكن تنزيلها. عندما تُكمل درس Study أو أداء Karaoke، تصبح نتيجته علنية تحت عنوان محفظتك: الأغنية والوقت ونتيجتك في كل سطر، وفي Study في كل محاولة. كما يمكن قراءة هذه النتائج كقائمة علنية من دون ذكر عنوان، وتعرض لوحة الصدارة للأغنية للأعضاء المسجّلين أسماء العرض مع سلاسل الأيام. ولا تتضمن كلمات الأغنية ولا الكلمات التي سُمعت ولا صوتك. ولا يظهر درس لم تكمله ولا أداء انقطع.\u2069

\u2067يتضمن سجلك الخاص كلمات الأغنية والكلمات التي سُمعت والدرجات وإعادة المحاولات. يحتفظ به المشغّل نحو ثلاثين يومًا بعد انتهاء الدرس أو الأداء، وأنت وحدك من يمكنه تنزيله أثناء تسجيل دخولك. تزول نتيجة Study العلنية مع ذلك السجل، أما نتيجة Karaoke العلنية فتبقى.\u2069

\u2067عندما يقرر المراجع بشأن رقصتك، تكون النتيجة علنية وتبقى. وهي تُظهر عنوان محفظتك والأغنية والجزء الذي رقصته والوقت وما إذا اجتزت المراجعة، ويمكن قراءتها أيضًا ضمن قائمة علنية من دون ذكر عنوان. وينطبق هذا أيضًا إذا لم تجتزها. ولا تتضمن التسجيلات الخاصة ولا نصوص الكلام المسموع ولا سجل إعادة المحاولات.\u2069

\u2067مقطعك خاص أثناء مراجعته. لا يمكن لأحد مشاهدته سواك ومشغّل المجتمع الذي يراجعه، لمدة تصل إلى سبعة أيام، أو حتى يقرر المراجع أو تسحبه. تُحذف الملفات من خادم المشغّل بعد نحو سبعة أيام من رفعها، حتى إذا انتهت المراجعة قبل ذلك. إذا اجتزت المراجعة، يُنشر الفيديو في منشورات المجتمع إلا إذا أوقفت «Post if it passes» قبل أن يقرر المراجع. وبعد نشره يمكن لأي شخص مشاهدته، وقد تبقى نسخ منه بعد إزالته.\u2069

\u2067يحمّل تسجيل الدخول خدمة حسابات خارجية (account.megaeth.com)، فتطّلع على زيارتك. إذا أتاح المجتمع التصويت والتعليق، فعليك مسح راحة يدك في تطبيق Very.org قبل أول تصويت أو تعليق. يحفظ الموقع مع حسابك رمزًا مشتقًا من النتيجة، حتى لا يشارك شخص واحد بحسابين، ويستخدمه مرة أخرى عند تصويتك أو تعليقك لاحقًا. وتستخدم المطالبة بجائزة تطبيق Very.org أيضًا وترسل التحقق عبر Very.org. ويرى من يدير المجتمع أسماء العرض للفائزين بالجوائز إلى جانب عناوين محافظهم.\u2069

\u2067التعليقات والردود علنية، ويظهر معها الاسم الموجود في حسابك والوقت. ونتيجة التصويت علنية أيضًا. لا تُظهر الصفحات من شارك في التصويت، لكن الموقع يحفظ كل تصويت مع الحساب الذي أجراه. ما دام التصويت والتعليق متاحين، يمكنك تغيير تصويتك أو إلغاؤه وحذف تعليقاتك إلا إذا كان حسابك محظورًا، ويمكن لمالك المجتمع إزالة التعليقات. لا يعود نص التعليق المحذوف أو المُزال ظاهرًا، ويُمحى من سجله في الموقع. أما بقية السجل وردود الآخرين فتبقى، وقد يبقى النص في نسخ أُخذت من قبل، مثل نسخة احتياطية. وما دام المالك يحظر حسابًا، تكون تعليقات ذلك الحساب مخفية ولا يُحتسب تصويته.\u2069

\u2067يمكن لأي شخص مشاهدة البث المباشر من دون تسجيل الدخول. عنوان البث والحساب الذي يستضيفه علنيان، حتى بعد انتهاء مدة إعادة البث. إعادة البث متاحة لمدة تصل إلى 72 ساعة من بداية البث. يُخزَّن الفيديو على Swarm، وهي شبكة تخزين خارج الموقع، وقد تبقى نسخ منه بعد انتهاء مدة إعادة البث. رسائل الدردشة علنية أثناء البث، ويظهر معها الاسم والصورة الموجودان في حساب المرسل. يعرض الموقع آخر 50 رسالة فقط ولا يحفظها مع إعادة البث.\u2069

\u2067استخدام الحساب نفسه في مجتمعات مختلفة يربط سجلاته العلنية فيها بعضها ببعض، وتغيير اسم العرض أو المعرّف لا يفصل السجلات التي أصبحت علنية. يحتفظ المشغّل بنتائج Karaoke والرقص العلنية وسجلات التشغيل الموجزة وإيصالات الإرسال وبيانات المعاملات لأكثر من ثلاثين يومًا لأغراض التحقق والاستعادة. سحب أغنية يخفيها هنا ويزيل ملفاتها المحفوظة لدى الموقع، لكن سجلها العلني والنسخ التي أُخذت في أماكن أخرى قد تبقى.\u2069`;

export const web2Terms = `This community is an early pilot on a test network, offering Study, Karaoke and Dance for practising songs. Practice relies on the community's available allowance and may pause if that allowance or a required service is unavailable. Signing in does not authorize any payment and does not promise money or prizes; rewards apply only when an explicit offer is shown for a song.

Using Study, Karaoke or Dance lets the community record your results under your account. ${resultTerms} An unfinished Study lesson earns no reward. Dance publishes a public, permanent pass or not-passed verdict linked to your account once the community operator reviews your submission, including a fail or a pass whose video you keep private.

Dance recordings are reviewed by hand by the community operator within seven days of upload; an unreviewed recording expires without a verdict. Keeping your Dance video private controls the video only and does not hide the public verdict or affect reward eligibility. You may withdraw a pending Dance submission before the operator decides; once the operator decides, the Dance verdict is public and permanent.

${videoTerms}

${participationTerms}

${resultTermsArabic}

${videoTermsArabic}

${participationTermsArabic}`;

export const web2Privacy = `For Study and Karaoke, your microphone audio goes through the community operator to ElevenLabs for speech recognition, with provider logging enabled. This pilot runs on a test network and does not promise end-to-end encryption from the speech provider or zero provider retention. For Dance, your camera video with its sound is uploaded to the community operator and processed on the operator's host, which puts the song in place of that sound and prepares the clip for review.

Voice messages sent to the Telegram bot also go to ElevenLabs with provider logging enabled, and Telegram keeps its own copy in the chat. The site does not save raw voice audio: it clears the Telegram file handle after grading or after 24 hours, closes an open lesson after 30 days, and removes Telegram lesson history about 30 days after the lesson ends.

Raw Study and Karaoke audio is used transiently and is not kept in history downloads. When you finish a Study lesson or a Karaoke take, its result is public under your wallet address: the song, the time and how you did on each line, in Study on each try. These results are also readable as a public list without naming an address, and the song leaderboard shows signed-in members display names with streaks. The lyrics, the words that were heard and your audio are not in it. A lesson you have not finished and a take that broke off are not shown.

Your own history has the lyrics, the words that were heard, grades and retries. The operator holds it for about thirty days after the lesson or take ends, and only you can download it while signed in. A public Study result goes away with that history; a public Karaoke result stays.

When a reviewer decides about your dance, the result is public and stays. It shows your wallet address, the song, the part you danced, the time, and whether you passed, and is also readable in a public list without naming an address. This is also true when you did not pass. It does not include private recordings, transcripts or retry history.

Your clip is private while it is reviewed. Only you and the reviewing community operator can view it, for up to seven days, or until the reviewer decides or you withdraw it. The files are deleted from the operator's server about seven days after upload, also when the review ends sooner. If you pass, the video is posted to the community feed unless you switch off "Post if it passes" before the reviewer decides. Then anyone can see it, and copies can remain after you remove it.

Signing in loads an external account service (account.megaeth.com), which sees your visit. Where the community has opened votes and comments, you scan your palm in the Very.org app before your first one. The site stores a code made from the result with your account, so that one person cannot take part with two accounts, and uses it again for your later votes and comments. Claiming a prize also uses the Very.org app and sends the check through Very.org. Whoever runs the community sees prize winners' display names beside their wallet addresses.

Comments and replies are public, with the name on your account and the time. Vote totals are public too. The pages do not show who voted, but the site stores each vote with the account that cast it. While voting and commenting are open, you can change or clear a vote and delete your own comments unless your account is blocked, and the community owner can remove comments. The text of a deleted or removed comment is no longer shown and is cleared from the site's record of it. The rest of that record and other people's replies stay, and copies made earlier, such as a backup, can still have the text. While the owner blocks an account, its comments are hidden and its votes are not counted.

Anyone can watch a Live without signing in. Its title and the account that hosts it are public, also after the replay ends. The replay is available for up to 72 hours from the start of the Live. The video is stored on Swarm, a storage network outside the site, and copies can remain after the replay ends. Chat messages are public while the Live runs, with the name and picture on the sender's account. The site shows only the latest 50 and does not save them with the replay.

Using the same account in different communities links their public histories, and changing a display name or handle cannot unlink records that are already public. The operator keeps public Karaoke and Dance results, compact operational records, submission receipts and transaction data beyond thirty days for verification and recovery. Withdrawing a song hides it here and removes the site's stored files for it, but the public record and copies made elsewhere can remain.

${privacyArabic}`;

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
