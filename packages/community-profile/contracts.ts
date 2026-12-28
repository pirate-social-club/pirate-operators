/** Public metadata is separate from credentials, private account IDs and handles. */
export interface PublicProfile {
  schema: "pirate.community-profile/1";
  communityId: string;
  authorId: string;
  revision: number;
  displayName: string | null;
  bio: string | null;
  avatarRef: string | null;
  coverRef: string | null;
  /** Private owner reads set this while returned text or media is still held. */
  returnHeld?: true;
}
export interface OwnerProfile {
  schema: "pirate.community-profile-owner/1";
  communityId: string;
  accountId: string;
  profile: PublicProfile;
  capabilities: { metadata: true; publicMedia: boolean; handles: false };
}
/** Straight RGBA8 from canvas ImageData, in row order, standard padded base64.
 * Avatar up to 512 × 512, cover up to 1440 × 720. Both fit one 7 MiB PUT.
 * Set the uploaded slot's ref to null. Without an upload, null removes and
 * the current ref retains. Each upload requires explicit publication consent. */
export interface ProfileImageUpload {
  publicConsent: true;
  width: number;
  height: number;
  rgbaBase64: string;
}
export interface ProfileMutation {
  uploads?: { avatar?: ProfileImageUpload; cover?: ProfileImageUpload };
  mutationId: string;
  expectedRevision: number;
  displayName: string | null;
  bio: string | null;
  avatarRef: string | null;
  coverRef: string | null;
}
export interface ProfileMutationReceipt {
  schema: "pirate.community-profile-mutation/1";
  mutationId: string;
  profile: PublicProfile;
}
export interface ProfileActivityPage<TPost> {
  schema: "pirate.community-profile-activity/1";
  communityId: string;
  authorId: string;
  profile: PublicProfile;
  items: TPost[];
  nextCursor: string | null;
  window: "current-public-catalogue";
}
