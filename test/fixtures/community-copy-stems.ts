import type { DatabaseSync } from "node:sqlite";
import { hashText } from "../../packages/community/common.ts";
import { RELEASE_POLICY } from "../../packages/community/manifest-core.ts";
import { CATALOG_OWNER_POLICY_VERSION, UNREGISTERED_OWNER_POLICY_VERSION } from "../../packages/community/owner-policy.ts";

// Persist the facts read by the archive in the migrated tables. A held master
// from before stems can acquire its first attachment after the master seal.
export async function archiveSongs(db: DatabaseSync, media: R2Bucket) {
  async function store(key: string) {
    const sha256 = hashText(key);
    const { etag } = (await media.put(key, key, { customMetadata: { sha256 } }))!;
    return { sha256, etag };
  }
  for (const [id, policy] of [["current", UNREGISTERED_OWNER_POLICY_VERSION], ["catalog", CATALOG_OWNER_POLICY_VERSION],
    ["historical", RELEASE_POLICY], ["draft", CATALOG_OWNER_POLICY_VERSION]]) {
    const key = "staging/" + id + "/audio", { sha256, etag } = await store(key);
    const pending = id === "draft";
    db.prepare(`INSERT INTO media_submissions(submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
      metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,object_key,object_etag,upload_state,created_at,sealed_at)
      VALUES(?,'host','author',?,?,?,?,'wallet','null',?,?,?,?,?,1,?)`)
      .run(id, hashText(id), id, hashText(id), JSON.stringify({ acceptedPolicy: policy }), sha256, key.length, key, etag,
        pending ? "uploaded" : "sealed", pending ? null : 10);
    if (!pending) db.prepare(`INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at)
      VALUES(?,?,?,?,?,10,10,10)`).run("publication:" + id, id, hashText(id), JSON.stringify({ policy: { version: policy } }),
        id === "historical" ? "held" : "admission");
    for (const slot of ["instrumental", "vocals"]) {
      if ((pending || id === "historical") && slot === "vocals") continue;
      const object = "stems/" + id + "/" + slot + "/upload", stem = await store(object);
      db.prepare(`INSERT INTO media_stems(submission_id,slot,sha256,byte_length,state,object_key,object_etag,duration_ms,created_at,sealed_at)
        VALUES(?,?,?,?,'sealed',?,?,1000,?,?)`).run(id, slot, stem.sha256, object.length, object, stem.etag,
          id === "historical" ? 20 : 2, id === "historical" ? 21 : 3);
    }
  }
}
