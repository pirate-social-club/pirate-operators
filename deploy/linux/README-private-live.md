# Private Live playback on a Handshake primary

This path is for disabled development. Setup stages the configuration and
unit text for review. It neither issues a playback right nor installs or
enables the units. Keep the registrar pins empty in this release. A fresh
site cannot yet obtain the required approval and playback right through
setup. A public writer is always refused on this route. A remote writer
cannot serve this loopback connection.

## Upgrade of a prepared primary

1. Verify the release and retain the previous verified release, site
   generation and writer choices. Record the result of
   `sudo /usr/bin/python3 -I -B /opt/pirate-writer/install-writer.py --status`.
   Check the running site for outstanding purchases, quotes, capture and
   replay preparation. Wait for all of them to settle. The writer update
   can restart the proxy and interrupt a running Live. It does not drain or
   resume a broadcast. The site upgrade refuses unfinished work before
   stopping and checks again after the stop.
2. Keep the existing writer and all paid records. The original peer
   configuration, running release and incoming release must agree on
   all five writer file digests. The reviewed `bee-proxy.mjs` SHA-256 is
   `8147d90f5cc9267e748d3e6206513209f2acc2e76ada6bba6de8772907317841`.
   A writer change needs a separate plan
   that works on both upgrade and return. Do not replace the writer to
   satisfy an incompatible shipment.
3. Run the [site upgrade checks](../../docs/self-hosting/upgrade.md) before
   requesting approval. Preparation and the last check before shutdown
   read the peer configuration against the setup receipt, verify the
   playback file and fetch the known piece through the running reader.
   Both checks also require the local writer files, running proxy,
   startup stamp and both lists of sites. A failed check leaves the
   application running. A separate writer on an ordinary site still
   receives only a reminder.
4. Use the normal approved upgrade. Before admitting members, check the
   same community, name, certificate, address and private writer on the
   selected generation. The launcher requires a fresh peer lifetime and
   the exact bytes of an existing piece through the private socket. A
   successful local identity probe alone is insufficient.
5. If the site upgrade fails, let the upgrade command finish its recorded
   return or recovery direction. Never force a rollback past the forward
   boundary. Keep the same writer through the return. An old proxy
   cannot read a dual-role entry. Never replace the binding ledger
   with an older copy.

## First installation remains blocked

Setup currently composes before the attended Wizard can obtain the
approval that composition requires. Later installation work must separate
preparation from admission, retain the approved configuration digest
and define how the staged files reach the peer. Keep member and writer
access closed until registrar approval and a verified playback path
are both present. The upgrade check assumes an already running reader
and cannot establish the first connection.

The separate local admission has to match the current writer and the
site's feed owner. The existing probe descriptor in the writer directory
contains `probeReference` and `probeSha256` for a known whole piece.
The private token belongs in the host state directory under
`private-playback/token`, outside every container mount. Never copy it
into the runtime directory. The private socket template accepts one
connection at a time. The site starts without its reader or author,
answers Live with 503 while either is away, and keeps connecting. Each
new connection is checked in full. One failed read or upload ends alone. The manager owns the disposable child and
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
