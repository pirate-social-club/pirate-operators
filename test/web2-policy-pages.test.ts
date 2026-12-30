import test from "node:test";
import assert from "node:assert/strict";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import {
  directoryV3Build,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import {
  communityFetch,
  type CommunityDependencies,
  type CommunityEnv,
} from "../services/community-application.ts";
import {
  web2PolicyPage,
  web2Privacy,
  web2Terms,
} from "../services/web2-policy-pages.ts";

test("Web2 /terms and /privacy serve plain editable pages in the community's name without withdrawal promises", async () => {
  const termsResponse = web2PolicyPage("/terms");
  const privacyResponse = web2PolicyPage("/privacy");
  assert.ok(termsResponse);
  assert.ok(privacyResponse);
  assert.equal(web2PolicyPage("/other"), null);
  assert.equal(termsResponse.status, 200);
  assert.equal(privacyResponse.status, 200);
  assert.equal(
    termsResponse.headers.get("Content-Type"),
    "text/plain; charset=utf-8",
  );
  assert.equal(
    privacyResponse.headers.get("Content-Type"),
    "text/plain; charset=utf-8",
  );

  const termsText = await termsResponse.text();
  const privacyText = await privacyResponse.text();
  assert.equal(termsText, web2Terms);
  assert.equal(privacyText, web2Privacy);

  for (const text of [termsText, privacyText]) {
    assert.equal(/\bpirate\b/i.test(text), false);
    assert.match(text, /Dance/);
    assert.match(text, /Study/);
    assert.match(text, /Karaoke/);
  }
  assert.equal(/\bwallet\b/i.test(termsText), false);
  // A member must be able to read that a failed dance is public as well.
  assert.match(privacyText, /the result is public and stays\. It shows your wallet address/);
  assert.match(privacyText, /This is also true when you did not pass\./);
  assert.match(privacyText, /for up to seven days, or until the reviewer decides or you withdraw it\./);
  assert.match(privacyText, /deleted from the operator's server about seven days after upload, also when the review ends sooner\./);
  // "Post if it passes" starts on.
  assert.match(privacyText, /If you pass, the video is posted to the community feed unless you switch off "Post if it passes"/);
  assert.match(termsText, /Signing in does not authorize any payment/);
  // Finished results are public by wallet, without lyrics, heard words or audio.
  assert.match(termsText, /Finished Study and Karaoke results are public: anyone can look them up by your account address/);
  assert.match(termsText, /The words that were heard and your audio are not public\./);
  assert.match(termsText, /نتائج Study وKaraoke المكتملة علنية/);
  assert.match(termsText, /أما الكلمات التي سُمعت وصوتك فليست علنية\./);
  assert.match(privacyText, /its result is public under your wallet address/);
  // Public Study results go away with the history, so they are not in this list.
  assert.match(privacyText, /The operator keeps public Karaoke and Dance results, compact operational records, .* beyond thirty days/);
  assert.match(privacyText, /The lyrics, the words that were heard and your audio are not in it\./);
  for (const text of [termsText, privacyText])
    assert.equal(/stay with the community|only if you (choose|turn on)/.test(text), false);
  assert.match(privacyText, /It does not include private recordings, transcripts or retry history\./);
  // The Arabic reader is told what is public, what is private and for how long.
  assert.match(privacyText, /تصبح نتيجته علنية تحت عنوان محفظتك/);
  assert.match(privacyText, /ولا تتضمن كلمات الأغنية ولا الكلمات التي سُمعت ولا صوتك\./);
  assert.match(privacyText, /تكون النتيجة علنية وتبقى\..* وينطبق هذا أيضًا إذا لم تجتزها\./);
  assert.match(privacyText, /يُنشر الفيديو في منشورات المجتمع إلا إذا أوقفت «Post if it passes»/);
  // Every Arabic paragraph reads right to left inside the plain text page.
  for (const text of [termsText, privacyText])
    for (const paragraph of text.split("\n\n").filter((part) => /[\u0600-\u06ff]/.test(part)))
      assert.match(paragraph, /^\u2067[^\n\u2067\u2069]+\u2069$/);
  // Said once, in the Dance paragraph.
  assert.equal(/Dance verdicts are public/i.test(privacyText), false);
  assert.match(termsText, /once the operator decides, the Dance verdict is public and permanent\./);
  // Posting screens carry no disclaimer, so Terms must say it in both languages.
  assert.match(termsText, /When you post a video, anyone can watch it and hear the song in it; the sound your device recorded is not used\./);
  assert.match(termsText, /The record of the post is public and permanent, and copies of the video and its audio can remain after you remove it\./);
  assert.match(termsText, /A Dance video that passes is posted unless you switch that off before the operator decides; the Dance verdict is public either way\./);
  assert.match(termsText, /يمكن لأي شخص مشاهدته وسماع الأغنية فيه، ولا يُستخدم الصوت الذي سجّله جهازك\. سجل النشر علني ودائم، وقد تبقى نسخ من الفيديو وصوته بعد إزالته\./);
  assert.match(termsText, /يُنشر فيديو الرقص إذا اجتاز المراجعة، إلا إذا أوقفت نشره/);
  assert.match(termsText, /أما نتيجة مراجعة الرقص فهي علنية في الحالتين\./);
  for (const text of [termsText, privacyText])
    assert.equal(/on[ -]chain|IPFS|blockchain|testnet/i.test(text), false);
  assert.equal(/may be corrected or marked invalid/i.test(termsText), false);
  for (const text of [termsText, privacyText]) assert.match(text, /on a test network/);
  assert.match(privacyText, /ElevenLabs/);
  assert.match(privacyText, /thirty days/i);
  assert.equal(/revoking enrollment/i.test(termsText), false);
  // Telegram voice notes, public result lists, leaderboard, external sign-in,
  // prize palm check, winners' names and withdrawn songs are disclosed in both languages.
  assert.match(privacyText, /Voice messages sent to the Telegram bot also go to ElevenLabs with provider logging enabled, and Telegram keeps its own copy in the chat\./);
  assert.match(privacyText, /clears the Telegram file handle after grading or after 24 hours, closes an open lesson after 30 days, and removes Telegram lesson history about 30 days after the lesson ends\./);
  assert.match(privacyText, /تُرسل الرسائل الصوتية الموجهة إلى بوت Telegram أيضًا إلى ElevenLabs مع تفعيل السجلات لدى مقدّم الخدمة، ويحتفظ Telegram بنسخته الخاصة في المحادثة\./);
  assert.match(privacyText, /يمسح مرجع الملف في Telegram بعد التقييم أو بعد 24 ساعة، ويغلق الدرس المفتوح بعد 30 يومًا، ويزيل سجل دروس Telegram بعد نحو 30 يومًا من انتهاء الدرس\./);
  assert.match(termsText, /They and Dance verdicts are also readable as public lists without naming an address, and the song leaderboard shows signed-in members display names with streaks\./);
  assert.match(termsText, /كما يمكن قراءتها وقراءة نتائج مراجعة الرقص كقوائم علنية من دون ذكر عنوان، وتعرض لوحة الصدارة للأغنية للأعضاء المسجّلين أسماء العرض مع سلاسل الأيام\./);
  assert.match(privacyText, /These results are also readable as a public list without naming an address, and the song leaderboard shows signed-in members display names with streaks\./);
  assert.match(privacyText, /and is also readable in a public list without naming an address\./);
  assert.match(privacyText, /كما يمكن قراءة هذه النتائج كقائمة علنية من دون ذكر عنوان، وتعرض لوحة الصدارة للأغنية للأعضاء المسجّلين أسماء العرض مع سلاسل الأيام\./);
  assert.match(privacyText, /ويمكن قراءتها أيضًا ضمن قائمة علنية من دون ذكر عنوان\./);
  assert.match(privacyText, /Signing in loads an external account service \(account\.megaeth\.com\), which sees your visit\./);
  assert.match(privacyText, /يحمّل تسجيل الدخول خدمة حسابات خارجية \(account\.megaeth\.com\)، فتطّلع على زيارتك\./);
  assert.match(privacyText, /Claiming a prize also uses the Very\.org app and sends the check through Very\.org\./);
  assert.match(privacyText, /وتستخدم المطالبة بجائزة تطبيق Very\.org أيضًا وترسل التحقق عبر Very\.org\./);
  assert.match(privacyText, /Whoever runs the community sees prize winners' display names beside their wallet addresses\./);
  assert.match(privacyText, /ويرى من يدير المجتمع أسماء العرض للفائزين بالجوائز إلى جانب عناوين محافظهم\./);
  assert.match(privacyText, /Withdrawing a song hides it here and removes the site's stored files for it, but the public record and copies made elsewhere can remain\./);
  assert.match(privacyText, /سحب أغنية يخفيها هنا ويزيل ملفاتها المحفوظة لدى الموقع، لكن سجلها العلني والنسخ التي أُخذت في أماكن أخرى قد تبقى\./);
});

test("communityFetch serves /terms and /privacy for Web2 deployments and rejects historical V4 policy routes", async () => {
  const communityKey = `0x${"d".repeat(64)}` as const;
  const communityId = directoryInstanceId(6343, communityKey);
  const origin = "https://community.example";
  const deployment = {
    schema: "pirate.community-deployment/2",
    origin,
    name: "Example Community",
    planId: "a".repeat(64),
    postingPeriod: "2026-12",
    rpcUrl: "https://rpc.example",
    ipfsGateways: ["https://ipfs.example"],
    managedOrigin: "https://managed.example",
    directoryProfile: web2ProfileDocument({
      schema: "pirate.web2-directory/3",
      chainId: 6343,
      communityKey,
      installationId: `0x${"e".repeat(64)}`,
      communityId,
      directory: `0x${"1".repeat(40)}`,
      directoryCodeHash: directoryV3Build.runtimeCodeHash,
      directoryAbiSha256: directoryV3Build.abiSha256,
      sourceCommit: "0".repeat(40),
      deploymentBlock: 1n,
    }),
    posts: {
      address: `0x${"3".repeat(40)}`,
      runtimeCodeHash: `0x${"4".repeat(64)}`,
      deploymentBlock: "1",
    },
    freshness: { maxSafeBlockAgeSeconds: "300" },
  };
  const env = {
    COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
  } as unknown as CommunityEnv;
  const ports = {
    configuration: async () => {
      throw Error("unexpected_configuration_read");
    },
    freshConfiguration: async () => {
      throw Error("unexpected_configuration_read");
    },
  } as unknown as CommunityDependencies;

  const terms = await communityFetch(new Request(`${origin}/terms`), env, ports);
  assert.equal(terms.status, 200, await terms.clone().text());
  assert.equal(
    terms.headers.get("content-type"),
    "text/plain; charset=utf-8",
  );
  const termsText = await terms.text();
  assert.equal(termsText, web2Terms);

  const privacy = await communityFetch(
    new Request(`${origin}/privacy`),
    env,
    ports,
  );
  assert.equal(privacy.status, 200, await privacy.clone().text());
  assert.equal(
    privacy.headers.get("content-type"),
    "text/plain; charset=utf-8",
  );
  const privacyText = await privacy.text();
  assert.equal(privacyText, web2Privacy);

  // A palm scan is needed to take part, not only to claim, and is then reused.
  assert.equal(/verification is required only/i.test(termsText), false);
  assert.match(termsText, /To vote, comment or reply on a song, .* scanning your palm in the Very\.org app\./);
  assert.match(termsText, /After your first vote or comment is saved, this account does not need to scan again/);
  assert.match(termsText, /Claiming winnings has its own check\./);
  assert.match(termsText, /بمسح راحة يدك في تطبيق Very\.org\. .* لا يحتاج هذا الحساب إلى المسح مرة أخرى/);
  assert.match(termsText, /وللمطالبة بالجوائز تحقّق خاص بها\./);
  // Votes are counted in public but stored by account.
  assert.match(privacyText, /The pages do not show who voted, but the site stores each vote with the account that cast it\./);
  assert.match(privacyText, /لا تُظهر الصفحات من شارك في التصويت، لكن الموقع يحفظ كل تصويت مع الحساب الذي أجراه\./);
  // Removal clears the text, not the replies or earlier copies.
  assert.match(privacyText, /other people's replies stay, and copies made earlier, such as a backup, can still have the text\./);
  assert.match(privacyText, /وردود الآخرين فتبقى، وقد يبقى النص في نسخ أُخذت من قبل/);
  // The replay is counted from the start of the Live, and the chat is not in it.
  for (const text of [termsText, privacyText]) {
    assert.match(text, /up to 72 hours from the start of the Live\./);
    assert.match(text, /لمدة تصل إلى 72 ساعة من بداية البث\./);
  }
  assert.match(privacyText, /copies can remain after the replay ends\. Chat messages are public while the Live runs/);
  assert.match(privacyText, /وقد تبقى نسخ منه بعد انتهاء مدة إعادة البث\. رسائل الدردشة علنية أثناء البث/);
  assert.match(privacyText, /shows only the latest 50 and does not save them with the replay\./);
  assert.match(privacyText, /آخر 50 رسالة فقط ولا يحفظها مع إعادة البث\./);

  const v4Terms = await communityFetch(
    new Request(`${origin}/learning/v4/terms`),
    env,
    ports,
  );
  assert.equal(v4Terms.status, 404);
});
