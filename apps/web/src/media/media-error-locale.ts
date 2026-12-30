// Why a video or a dance was refused or failed, in Arabic. Each line holds the
// English it translates, which is in client.ts: when that changes, the types
// no longer fit until the Arabic here is read again.
import type { MediaMessages } from "./client.ts";

type Translations = { readonly [Key in keyof MediaMessages]: readonly [english: MediaMessages[Key], arabic: string] };

// Names of pages that are still English stay as they are written there.
export const mediaErrorsAr: Translations = {
  unknown: [
    "That didn’t work. Try again.",
    "لم ينجح ذلك. حاول مرة أخرى.",
  ],
  derivative_video_blocked: [
    "This song’s owner doesn’t allow videos to be posted to it.",
    "لا يسمح مالك هذه الأغنية بنشر مقاطع فيديو عليها.",
  ],
  media_public_posting_not_permitted: [
    "Public video posting is not enabled for this account.",
    "نشر الفيديو للعموم غير مفعّل لهذا الحساب.",
  ],
  song_withdrawn: [
    "This song is no longer available.",
    "لم تعد هذه الأغنية متاحة.",
  ],
  media_publishing_unavailable: [
    "Video posts aren’t available right now. Try later.",
    "نشر الفيديو غير متاح الآن. حاول لاحقًا.",
  ],
  media_processor_unavailable: [
    "Your recording is saved. Try again later.",
    "تسجيلك محفوظ. حاول مرة أخرى لاحقًا.",
  ],
  media_processing_failed: [
    "That video didn’t work. Choose another.",
    "لم ينجح هذا الفيديو. اختر فيديو آخر.",
  ],
  media_source_too_short: [
    "The recording must cover the entire selected song segment.",
    "يجب أن يغطي التسجيل الجزء المختار من الأغنية كاملًا.",
  ],
  media_video_too_short: [
    "The picture is shorter than your part of the song.",
    "الصورة أقصر من الجزء الذي اخترته من الأغنية.",
  ],
  media_commit_outcome_unknown: [
    "Couldn’t confirm it. Check before you try again.",
    "تعذّر التأكيد. تحقّق قبل أن تحاول مرة أخرى.",
  ],
  media_private_policy_unconfigured: [
    "Not available here.",
    "غير متاح هنا.",
  ],
  media_video_invalid: [
    "Choose an MP4, MOV or WebM video with a valid picture.",
    "اختر فيديو MP4 أو MOV أو WebM بصورة سليمة.",
  ],
  media_recording_mismatch: [
    "That file didn’t match. Choose it again.",
    "الملف غير مطابق. اختره مرة أخرى.",
  ],
  media_song_revision_changed: [
    "This changed. Reload to continue.",
    "تغيّر هذا. أعد تحميل الصفحة للمتابعة.",
  ],
  media_account_inactive: [
    "Reconnect your community account before continuing.",
    "أعد ربط حسابك في المجتمع قبل المتابعة.",
  ],
  media_upload_expired: [
    "The upload expired. Start again with the same recording.",
    "انتهت مهلة الرفع. ابدأ من جديد بالتسجيل نفسه.",
  ],
  media_too_large: [
    "That video is too large. Choose one up to 32 MB.",
    "هذا الفيديو كبير جدًا. اختر فيديو لا يتجاوز 32 ميغابايت.",
  ],
  media_retry_unavailable: [
    "That video didn’t work. Choose another.",
    "لم ينجح هذا الفيديو. اختر فيديو آخر.",
  ],
  media_capacity_full: [
    "Posting isn’t possible right now. Try again later.",
    "النشر غير ممكن الآن. حاول لاحقًا.",
  ],
  media_capacity_full_unfinished: [
    "Too many unfinished videos or dances. Withdraw a video in Settings, Your videos. Unfinished dances clear after 2 days.",
    "هناك الكثير من الفيديوهات أو الرقصات غير المكتملة. اسحب فيديو من Settings، ضمن Your videos. تُزال الرقصات غير المكتملة بعد يومين.",
  ],
  media_capacity_full_community: [
    "Too many videos are being posted here. Try later.",
    "يُنشر هنا الكثير من الفيديوهات الآن. حاول لاحقًا.",
  ],
  media_capacity_full_members_stopped: [
    "Only the owner can post videos here right now. Try later.",
    "يمكن للمالك وحده نشر الفيديوهات هنا الآن. حاول لاحقًا.",
  ],
  media_capacity_full_today: [
    "You’ve posted the most videos for one day. Try tomorrow.",
    "بلغت الحد الأقصى من الفيديوهات لليوم. حاول غدًا.",
  ],
  media_capacity_full_dances_today: [
    "You’ve sent the most dances for one day. Try tomorrow.",
    "بلغت الحد الأقصى من الرقصات لليوم. حاول غدًا.",
  ],
};
