# Private Live playback on a Handshake primary

This path is for disabled development. Setup stages the configuration and
unit text for review. It neither issues a playback right nor installs or
enables the units. Keep the registrar pins empty in this release. A fresh
site cannot yet obtain the required approval and playback right through
setup. A public writer is always refused on this route. A remote writer
cannot serve this loopback connection.

## Order for a reviewed release

1. Verify the release and retain the previous verified release, site
   generation and writer choices. Record the result of
   `sudo /usr/bin/python3 -I -B /opt/pirate-writer/install-writer.py --status`.
   Check the running site for outstanding purchases, quotes, capture and
   replay preparation. Wait for all of them to settle. The writer update
   can restart the proxy and interrupt a running Live. It does not drain or
   resume a broadcast. The site upgrade refuses unfinished work before
   stopping and checks again after the stop.
2. Update the writer once, before the site. In a separate empty directory
   use the absolute archive path in
   `sudo tar -xf /path/to/release-primary.tar --strip-components=4 release/source/deploy/bee-writer`.
   Compare `sha256sum bee-proxy.mjs` with
   `97518ef02497b661e9ecc091bc2d5b10cdb8d0033cad10b6902bd851974a7c21`.
   Run `sudo /usr/bin/python3 -I -B install-writer.py /etc/pirate-writer/choices.json .`.
   Require exit zero and installed status. Repeat the status check and
   require ready for this site. Keep the binding file and all paid records.
3. Run the [site upgrade checks](../../docs/self-hosting/upgrade.md) before
   requesting approval. The updater compares the five shipped writer
   files, running proxy, startup stamp and both lists of sites. A stale or
   stopped local writer leaves the application running. Correct that
   problem and repeat the check. A separate writer on an ordinary site
   still receives only a reminder.
4. Use the normal approved upgrade. Before admitting members, check the
   same community, name, certificate, address and private writer on the
   selected generation. The launcher requires a fresh peer lifetime and
   the exact bytes of an existing piece through the private socket. A
   successful local identity probe alone is insufficient.
5. If the site upgrade fails, let the upgrade command finish its recorded
   return or recovery direction. Never force a rollback past the forward
   boundary. Keep the compatible new writer through the return. A legacy
   site with its original admission can use the new proxy. To revert the
   writer itself, first stop all private use and verify that no admission
   contains a playback hash. Wait for settlement again, then repeat step
   2 with the previously verified payload and its own approved digest.
   An old proxy cannot read a dual-role entry. Never restore an older
   binding ledger over newer paid records.

## Pending installation and acceptance

The separate local admission has to match the current writer and the
site's feed owner. The existing probe descriptor in the writer directory
contains `probeReference` and `probeSha256` for a known whole piece.
The private token belongs in the host state directory under
`private-playback/token`, outside every container mount. Never copy it
into the runtime directory. The private socket template accepts one
connection per serve boot. The manager owns the disposable child and
keeps the mounted parent. After a crash, upgrade or permitted return,
the next boot verifies the installed records again. A move also requires
fencing the old writer, preserving paid bindings, fresh placement and
registrar approval. Never copy a boot directory.

A real installation still needs independent review, verification of
effective PID and mount isolation on its machine, and an installed
restart and recovery rehearsal. A Handshake primary with a .eth page
also needs independent ENS mirror admission and readback. Neither that
page nor an approved primary authorizes publication, checkout, a payment
or a broadcast. The private peer is read-only. The ordinary public
viewer gateway and the private publication path still need qualification
before someone can host a Live on this profile.
