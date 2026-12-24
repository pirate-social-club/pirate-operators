/** A community came back from a copy, and what the lost server did after that
 * copy is not known here. The control service writes this file beside the plan;
 * the site reads it. */
export const RETURN_HOLD = "web2-return-hold.json";
export interface ReturnHold {
  schema: "pirate.community-return-hold/1";
  /** Names this return. The releases are in the database, and so in the next
   * copy: there they must not count for the return after this one. */
  copySha256: string;
}
