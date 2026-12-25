// An account that the community's owner has blocked. One row beside the other
// small facts in karaoke_state, so an installed community needs no migration.
// Nothing that was posted is deleted: without the row it is back. A video that was
// not posted yet fails, and its author can send it again after the block. Only a
// dance that a review had released to be posted cannot be sent again.
const PREFIX = "blocked:";
export const blockKey = (accountId: string) => PREFIX + accountId;
/** Whether the account in this SQL expression is blocked. */
export const isBlocked = (account: string) =>
  `EXISTS(SELECT 1 FROM karaoke_state blocks WHERE blocks.key='${PREFIX}'||${account})`;
