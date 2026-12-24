// Why a video or a dance was refused or failed, in Arabic. The English is in
// client.ts; the type keeps the two complete.
import type { MediaMessageKey } from "./client.ts";

// Names of pages that are still English stay as they are written there.
export const mediaErrorsAr: Readonly<Record<MediaMessageKey | "unknown", string>> = {
  unknown: "لم ينجح ذلك. حاول مرة أخرى.",
  derivative_video_blocked: "لا يسمح مالك هذه الأغنية بنشر مقاطع فيديو عليها.",
  media_public_posting_not_permitted: "نشر الفيديو للعموم غير مفعّل لهذا الحساب.",
  song_withdrawn: "لم تعد هذه الأغنية متاحة.",
  media_publishing_unavailable: "نشر الفيديو غير متاح الآن. حاول لاحقًا.",
  media_processor_unavailable: "تسجيلك محفوظ. حاول مرة أخرى لاحقًا.",
  media_processing_failed: "لم ينجح هذا الفيديو. اختر فيديو آخر.",
  media_source_too_short: "يجب أن يغطي التسجيل الجزء المختار من الأغنية كاملًا.",
  media_video_too_short: "الصورة أقصر من الجزء الذي اخترته من الأغنية.",
  media_commit_outcome_unknown: "تعذّر التأكيد. تحقّق قبل أن تحاول مرة أخرى.",
  media_private_policy_unconfigured: "غير متاح هنا.",
  media_video_invalid: "اختر فيديو MP4 أو MOV أو WebM بصورة سليمة.",
  media_recording_mismatch: "الملف غير مطابق. اختره مرة أخرى.",
  media_song_revision_changed: "تغيّر هذا. أعد تحميل الصفحة للمتابعة.",
  media_account_inactive: "أعد ربط حسابك في المجتمع قبل المتابعة.",
  media_upload_expired: "انتهت مهلة الرفع. ابدأ من جديد بالتسجيل نفسه.",
  media_too_large: "هذا الفيديو كبير جدًا. اختر فيديو لا يتجاوز 32 ميغابايت.",
  media_retry_unavailable: "لم ينجح هذا الفيديو. اختر فيديو آخر.",
  media_capacity_full: "لا توجد مساحة لفيديو آخر. أزل واحدًا من Settings، أو حاول لاحقًا.",
  media_capacity_full_unfinished: "لديك الكثير من الفيديوهات غير المكتملة. اسحب واحدًا من Settings، ضمن Your videos.",
  media_capacity_full_community: "يُنشر هنا الكثير من الفيديوهات الآن. حاول لاحقًا.",
  media_capacity_full_today: "بلغت الحد الأقصى من الفيديوهات لليوم. حاول غدًا.",
};
