/** Optional reply beside broadcast metadata. Only public profile fields travel. */
export interface LiveChatMessage {
  id: string;
  authorId: string;
  isHost: boolean;
  name: string;
  avatar?: string;
  text: string;
}

export interface LiveChatUpdate {
  cursor: string;
  /** Replace the local window after a gap, removal or process restart. */
  reset: boolean;
  messages: LiveChatMessage[];
}

export const CHAT_WINDOW = 50;
export const CHAT_LENGTH = 200;
export const CHAT_HEADER = "x-live-chat";
