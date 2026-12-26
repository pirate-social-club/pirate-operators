# Check one interrupted video storage purchase

A 202 from the private release service means the original add may have reached storage. Keep the job and its holds. Do not upload again, cancel it or edit the journal. The existing offline `--action status` reports local counts only. It never runs this command.

1. Stop the Web2 control service cleanly. Keep its managed key agent available. Leave any upgrade, restore or maintenance in control until it finishes. Use the installed signed release containing this command.
2. Identify the original post from the private media record at `community_media.body.videoPost.postId`. Select the exact failed role, one of `video`, `manifest` or `hidden`. Save just those two fields in a mode 0600 JSON file inside a mode 0700 directory. For example, replace the placeholder in `{"postId":"<original lowercase 0x plus 64 hex digits>","role":"video"}`. If the association is unknown, stop. Counts, a matching filename or a visible CID alone cannot select the right job.
3. As the installation operator, set `RELEASE` to the current signed release root, `SERVICE` to its private `web2-local-installation.json` and `TARGET` to the private target file. Use absolute paths. The command acquires the service lease and may contact storage for readback. Run it only when authorized to make those reads.

```sh
env -u NODE_PATH -u NODE_OPTIONS "$RELEASE/toolchain/node" \
  --import "$RELEASE/toolchain/node_modules/tsx/dist/loader.mjs" \
  "$RELEASE/source/deploy/linux/web2-reconcile-pin.ts" "$SERVICE" "$TARGET"
```

Exit 0 means the original holds are settled. With `confirmed`, the command verified recursive retention in the recorded bucket generation and independent retrieval matching the CID, SHA-256 and length. With `already_confirmed`, it found the completed local result and skipped the network. Restart the service normally to continue the original job. This check cannot publish content or verify a provider invoice.

Exit 1 leaves work open. For `refused`, the saved receipt shows that storage declined the purchase. Another upload can supply identical bytes. The command skips storage reads and preserves the request, receipt and holds. Leave retry or withdrawal to the original publisher.

For `pending`, wait for storage and gateway visibility before checking the same target again. For `absent` or `prepared`, there is no recorded dispatch to settle. For `withdrawn`, leave the existing removal workflow in control. For `shared_root`, local purchases share the CID and its presence cannot distinguish them. For `blocked`, verify the service is stopped and the original signed installation, vault generation and journal are intact. Preserve all journal files together. An interrupted settlement can resume on the same target.

This command handles video post purchases only. Song releases have their own signed release context and status route. It does not check those purchases, release holds on missing pins or resolve a lost journal.
