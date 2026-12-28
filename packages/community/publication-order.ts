import { token } from "./common.ts";

/** The order in which this site accepted a song and its later changes. Two
 * equal edits in one clock tick leave the same display row, so only a row per
 * accepted command tells them apart. Each statement goes in its writer's batch,
 * directly after the write that it records: changes() is that write's count. */

/** Only a Web2 site has the table. Elsewhere the writers work as before. */
export async function keepsPublicationOrder(db: D1Database) {
  return await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='song_publication_order'").first() !== null;
}

/** After the insert of the publication job. A repeated seal inserts no job. */
export const acceptedSong = (db: D1Database, communityId: string, submissionId: string, inputHash: string) =>
  db.prepare(
    `INSERT INTO song_publication_order(community_id,post_id,ordinal,submission_id,request_hash,input_hash,prior,change,event)
     SELECT ?,s.post_id,1,s.submission_id,s.request_hash,?,NULL,k.value,?
     FROM media_submissions s LEFT JOIN karaoke_state k ON k.key='publicSong:'||?||':'||s.post_id
     WHERE changes()=1 AND s.submission_id=?`,
  ).bind(communityId, inputHash, event(), communityId, submissionId);

/** After the write of a title, an artist or a withdrawal. A song that has no
 * first row gets none here, and nothing follows a withdrawal. */
export const acceptedChange = (db: D1Database, communityId: string, postId: string) =>
  db.prepare(
    `INSERT INTO song_publication_order(community_id,post_id,ordinal,submission_id,request_hash,input_hash,prior,change,event)
     SELECT o.community_id,o.post_id,o.ordinal+1,o.submission_id,o.request_hash,o.input_hash,o.change,k.value,?
     FROM song_publication_order o JOIN karaoke_state k ON k.key='publicSong:'||o.community_id||':'||o.post_id
     WHERE changes()=1 AND o.community_id=? AND o.post_id=? AND json_extract(o.change,'$.withdrawnAt') IS NULL
       AND o.ordinal=(SELECT max(ordinal) FROM song_publication_order WHERE community_id=o.community_id AND post_id=o.post_id)`,
  ).bind(event(), communityId, postId);

const event = () => token().slice(0, 32);
