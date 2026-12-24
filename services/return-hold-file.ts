/** A community came back from a copy, and what the lost server did after that
 * copy is not known here. The control service writes this file beside the plan;
 * the site reads it. */
export const RETURN_HOLD = "web2-return-hold.json";
/** An open paid Live whose storage belonged to a writer that is gone, by order. The
 * return writes it into karaoke_state, beside its releases. */
export const LOST_LIVE = "communityReturn:lostLive:";
export interface LostLive { copySha256: string; payer: string; paid: boolean; settledAt: number; /** The lost server had closed it itself. */ closed?: boolean }
export interface ReturnHold {
  schema: "pirate.community-return-hold/1";
  copySha256: string;
  /** Random, made with this file on the new server. A release names it. The
   * releases are in the database, and so in the next copy: there they must not
   * count for the return after this one, whatever digest setup was given. */
  returnId: string;
}
