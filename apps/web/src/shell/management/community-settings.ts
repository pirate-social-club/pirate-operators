// What Management's settings pages show and change. They are the setup
// wizard's choices, kept editable after launch.
export interface CommunityProfile {
  readonly name: string;
  readonly description: string;
  readonly coverSrc?: string;
  readonly avatarSrc?: string;
}
export interface ProfileDraft {
  readonly name: string;
  readonly description: string;
  /** Only when a new picture was chosen. */
  readonly cover?: File;
  readonly avatar?: File;
}
export interface CommunityLink {
  readonly id: string;
  readonly name: string;
  readonly url: string;
}
/** Services the community reaches with its own secret. */
export type ConnectionId = "elevenlabs" | "storage" | "telegram";
export type AddressKind = "main" | "ens" | "handshake";
export interface HiddenPost {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
}
export interface CommunitySettings {
  readonly profile: CommunityProfile;
  readonly links: readonly CommunityLink[];
  readonly address: { readonly main: string; readonly ens?: string; readonly handshake?: string };
  /** The saved secret itself never reaches the browser. */
  readonly connections: {
    readonly elevenlabs: boolean;
    readonly storage: boolean;
    /** The bot's @username. */
    readonly telegram?: string;
  };
  readonly hiddenPosts: readonly HiddenPost[];
}

/** Null once done, otherwise the sentence to show. */
export type SettingResult = Promise<string | null>;

export interface CommunitySettingsActions {
  readonly saveProfile: (draft: ProfileDraft) => SettingResult;
  /** A link without an id is new. */
  readonly saveLink: (link: Omit<CommunityLink, "id"> & { id?: string }) => SettingResult;
  readonly removeLink: (id: string) => SettingResult;
  readonly checkConnection: (id: ConnectionId) => SettingResult;
  readonly replaceKey: (id: ConnectionId, key: string) => SettingResult;
  readonly disconnectTelegram: () => SettingResult;
  readonly restorePost: (id: string) => SettingResult;
  /** Opens the steps for one address. */
  readonly openAddress: (kind: AddressKind) => void;
}

/** A web address as typed, or null. Only https is ever stored. */
export function webAddress(input: string): string | null {
  const typed = input.trim();
  const withScheme = /^[a-z][a-z\d+.-]*:/i.test(typed) ? typed : `https://${typed}`;
  try {
    const url = new URL(withScheme);
    return url.protocol === "https:" && url.hostname.includes(".") && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}
/** An address without its scheme or closing slash. */
export const shortAddress = (url: string) => url.replace(/^https:\/\//, "").replace(/\/$/, "");
