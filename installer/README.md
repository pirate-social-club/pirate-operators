# Preparing the installation command

The installer is under development. There is no approved block to publish yet.
The release workflow, shared service and host launcher must agree on the
interfaces below. The offline test uses disposable substitutes for the last two.

## Release review

Use a clean checkout of the approved release commit. Save the five assignments
from the release workflow summary together in a file. Review `COMMIT`,
`SHIPMENT_SHA256`, `DOWNLOAD_SHA256`, `RECEIVER_SHA256` and `SETUP_SHA256`
against the public readback. Run `python3 -IB installer/render.py` with that
file and the public HTTPS service origin (without a path) as its two arguments.
Link to the resulting public availability URL beside the block so the owner can
check availability before renting a server.
The renderer checks HEAD and compares the renderer, pasted login code and
bootstrap against their committed bytes before pinning
`installer/bootstrap.py` from that revision.
Check the public raw file against that pin too.

For release review, put the port forward on the initial SSH login line.
The owner supplies their own destination and provider options.

```sh
ssh -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -L localhost:8789:127.0.0.1:8789 USER@SERVER
```

The candidate README should then show the renderer's single block to paste
into that session. Keep the login open and use the private browser link on
the same computer. If SSH cannot bind the local port, check for a previous
tunnel on 8789 and close it if it is yours. Never expose the setup port.
The reviewed README is the trust anchor. Never take replacement hashes from
release assets.

Before publishing, test the rendered candidate from a fresh VPS without
repository access. Confirm the private handoff, owner access, public site,
posting and signed-out playback with the real shared service. Check the
advertised names individually. Replace the pre-launch notice only after that
journey works.

## Login and account approval

The regular login still needs an interactive terminal and sudo access for
later host work. The proposed root path is a simulation only. It assumes a
fresh Ubuntu host with the standard account tools, `runuser`, `setpriv`,
sudo installed, and executable home filesystems. Use the same initial forward
and the same block for either login. Do not run downloaded files as root.

Only the reviewed text of `login.py` in the pasted block handles a root login.
The terminal asks for approval before creating a locked `pirate-setup`
account, its own group and a private home. Declining stops before creation or
download. The account has no login shell, extra groups or new sudo rules.
The login code stores its own reviewed text and the account and home identity
in a root-only return command. Each repeat asks again before switching users.
An existing account without this record, an occupied home, a partially written
record or a changed identity stops setup. Have the host administrator check
the conflict before retrying. Never adopt a leftover account or remove setup
state to work around a refusal.

The switch uses a separate pseudo-terminal within the same SSH session,
a clean environment and `no_new_privs`. The child checks its user and group
before downloading anything or running the local return command. Download,
verification, the private setup page and the receiver must stay under this
unprivileged identity. A future privileged host operation needs its own
explicit terminal approval. The switch provides no such authority.

## Boundaries

The bootstrap runs without root. It checks the host and uses the pinned
`release-download.py` and the shipment's own
[`verify` command](../docs/self-hosting/web2-release-shipment.md).
An interrupted download stays under `~/.pirate-install`. Repeat the same block
as the same user. The installer locks this directory and refuses to mix
shipments. It never runs the application image, changes packages or opens
public ports. Local listener checks cannot determine inbound firewall access.
The downloader checks remaining space after the bootstrap's 2 GiB reserve
check. The launcher must account for actual per-mount needs and finished steps.
The bootstrap and downloader scripts are each capped at 1 MiB. The availability
response is capped at 4 KiB, including when the response is chunked.

## Public availability

The proposed anonymous GET uses `/install/v1/<commit>` on the reviewed service
origin. Keep the enrollment-specific POST separate. The bootstrap checks
availability before fetching the release and again before opening setup. It
requires HTTP 200 without a redirect and exactly four JSON fields. These are
`ready` set to true, `chainId` set to 6343, `sourceHead` equal to the requested
approved VPS commit, and `serviceInterfaceSha256` equal to the hash of
`service-interface.json` in the supported release. The service can run a
different revision and support several VPS commits at once.

The service must check its approved releases and current evidence for
registration, capacity, signing, publishing and recognition. An availability
check allocates nothing. Recheck at enrollment. Stale or conflicting evidence
must block new setups.

## Private setup and reconnect

These are proposed interfaces for the verified `web2-host-setup-cli.py`.
Each action takes the shipment directory, shipment SHA-256 and release-specific
availability URL, in that order. The launcher must work locally during a
shared outage. Both actions run as the installation user. The launcher must
establish ownership from protected host state and actual socket owners independently of
the user's download cache.

1. `--private-setup-status` is read-only. Return only a JSON object on stdout.
   Return `{"state":"new"}` only for a fresh host. Otherwise return exactly
   `state` set to `resume`, `uid` (the installation account’s numeric ID),
   `installationId` (the stable host journal ID), `shipmentSha256` and
   `listeners`. Include one object with integer `port` and `inode` for each
   owned TCP listening socket on 80 and 443, including IPv6. Use an empty
   array before public startup. Refuse ambiguous, unrelated or unverifiable
   state. A matching port number or process name is insufficient.
2. `--private-setup` with no extra arguments starts a fresh setup only. With
   `--resume ID` it may reopen only the identified installation. Reconcile
   pending operations before any retry. With `--inspect ID` it may open only
   a read-only view of that installation during an outage. Never fall back
   to creating a new site. Revalidate ownership, shipment, user, mode and
   listeners under the host lock before acting. Return only the private
   [pairing link](../deploy/linux/operator-forwarding.ts) and a newline on
   stdout within two minutes. Keep the loopback listener running after exit
   and removal of the temporary launcher files.

Use `127.0.0.1:8789` for both the names page and the Wizard. Transfer the
paired owner between them inside setup. Verify that the port is held by
the intended service. On reconnect, issue a fresh single-use pairing link
while preserving the existing session until replaced. A paired page may
respond with 403 until a fresh link exists. The bootstrap requires a 200 on
an unauthenticated GET of `/` before showing a link. It never sends the
fragment in the probe or prints the link to stdout. The launcher may report
one JSON object on stderr with `error` set to `port_not_held_by_site`,
`setup_port_in_use` or
`pending_operation_conflict`. Only fixed messages reach the user.

Setup never reconstructs the SSH destination. SSH metadata alone cannot
establish public reachability. Verify DNS, public IPv4 and port access in the
product before approval. A missing controlling terminal and IPv6-only hosting
are unsupported. Do not run the receiver as root.

If SSH disconnects, log in with the same forward and reload the existing tab.
Keep the paired session and its pending approvals. For a new browser or a
restart, the fixture tests `~/.pirate-install/open` from the original SSH login.
For root, the host command verifies the same account and drops privileges
before invoking the installation user’s copy. If the first handoff never
finished, repeat the original block. The user’s copy is written only after
a verified handoff and checks its saved bootstrap, the shipment and the
stable installation ID. It cannot start a new installation.
It never downloads code. A failed availability check or a clock that has yet
to synchronize selects inspection only. The launcher must still authenticate
the caller and installation independently. The saved files are under the
installing user's control and must never grant privileges.

On repeat, a complete cached shipment goes through the pinned receiver again
without a new release download. The bootstrap compares launcher evidence with
the installation user, shipment and every public socket inode. It checks that
the installation stays the same across the availability request. It refuses
occupied ports without that evidence. Keep the cache until setup finishes.
An incomplete cache cannot establish ownership, and the initial bootstrap
still needs GitHub access. The launcher must size remaining writes on resume.

The existing choices-file launcher cannot yet perform these actions.
The local return command still needs testing with the real launcher. Browser
setup still needs DNS and reachability checks, explicit consent for permanent
choices, enrollment and recognition integration. Request privileged work
explicitly on the host. Never request a sudo password in the browser.

## Offline checks

Run `/usr/bin/python3 -IB installer/test_login.py` as a regular Linux user.
It exercises the rendered block, terminal prompt, release hashes, actual
receiver, launcher fixture and cached return with file-backed transfers and a
simulated page. It substitutes host account and group facts, account creation
and the user switch. It checks cancellation, interrupted creation, identity
and ownership changes, failed switching, disconnects and repeats. It opens
no sockets. It does not prove real account creation, PAM, terminal forwarding,
privilege changes, browser pairing or the permanent service transition.

The separate loopback integration suite below needs a private network
namespace.

Use a regular Linux account with Python 3.11 or later, curl, OpenSSL, sudo
installed and user namespaces available. Isolate the fixture's port 8789 from
any existing listeners.

```sh
unshare --user --map-current-user --net --keep-caps /bin/bash -c 'ip link set lo up && /usr/bin/python3 -IB installer/test_install.py'
```

The test runs the renderer's shell block with disposable URLs and pins. It uses
a temporary TLS certificate, simulated machine facts, the repository downloader
pointed at loopback, the real receiver and a minimal image and release archive.
A fixture launcher simulates a protected journal and returns a private link
to a local page. Public socket ownership is simulated. An HTTP client
opens the page and checks that the fragment stays out of requests and logs.
No SSH connection, browser pairing, privileged installation or live provider
is exercised.
