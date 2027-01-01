"""Host-side join for the private installer. No browser commands or paths.

The host driver independently verifies the installer UID, retained shipment
and pinned launcher. Only that driver may supply the observation transport
and request confirmation. A draft or an owner link grants no host authority.
"""
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import tempfile
import time

from web2_host_setup_attended import ATTENDED
from web2_host_setup_base import require, Stop
from web2_host_setup_choices import closed, parse_choices, service_user
import web2_host_setup_first_run as first
from web2_host_setup_space import staged_file
from web2_host_setup_start import installer

INVALID = "site_evidence_invalid"
CONFLICT = "pending_operation_conflict"
INTERFACE = (b'{"schema":"pirate.vps-service-interface/1","publishing":"pirate-managed-web2/1",'
             b'"recognition":"pirate.recognition-collector/1"}\n')


def digest(value):
    # profileDigest for the closed ASCII request and integer timestamps.
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).digest()


def controller(host, service, state):
    observe = getattr(host, "site_evidence", None)
    require(callable(observe), "site_evidence_unavailable")
    name = state["draft"]["hostname"]
    require(not name.endswith((".eth", ".localhost")), "web2_name_required")
    request = dict(schema="pirate.web2-site-request/1", chainId=6343, audience=service["origin"],
                   nonce=secrets.token_hex(32), origin="https://" + name, hostnameMode="web2", **state)
    # The verifier must prove the connected account, name control, DNS and
    # public reachability for this exact request. Neither settings nor a wallet
    # address returned by the private page qualifies.
    signed = observe(json.loads(json.dumps(request)))
    require(signed is not None, "site_evidence_unavailable")
    try:
        trust = service["trust"]
        closed(signed, ("schema", "keyId", "body", "signature"))
        body = closed(signed["body"], ("schema", "request", "issuedAt", "expiresAt", "controller",
                                      "nameControlled", "reachable"))
        issued, expires = body["issuedAt"], body["expiresAt"]
        require(signed["schema"] == "pirate.local-signed-record/1" and signed["keyId"] == trust["keyId"]
                and body["schema"] == "pirate.web2-site-evidence/1" and digest(body["request"]) == digest(request)
                and body["nameControlled"] is True and body["reachable"] is True
                and type(issued) is int and type(expires) is int and issued <= time.time() < expires <= issued + 300
                and re.fullmatch("0x(?!0{40})[0-9a-f]{40}", body["controller"]), INVALID)
        # Same Ed25519 envelope as installed-records.ts. The machine has
        # OpenSSL but no installed Node runtime until after site confirmation.
        key = base64.b64decode(trust["spki"], validate=True)
        signature = base64.urlsafe_b64decode(signed["signature"] + "==")
        require(len(key) == 44 and key.startswith(bytes.fromhex("302a300506032b6570032100"))
                and len(signature) == 64 and base64.urlsafe_b64encode(signature).decode().rstrip("=") == signed["signature"],
                INVALID)
        with tempfile.TemporaryDirectory() as work:
            public, message, proof = (Path(work) / name for name in ("public", "message", "proof"))
            public.write_bytes(key)
            message.write_bytes(digest(body))
            proof.write_bytes(signature)
            result = subprocess.run(["/usr/bin/openssl", "pkeyutl", "-verify", "-pubin", "-keyform", "DER",
                                     "-inkey", public, "-rawin", "-in", message, "-sigfile", proof],
                                    env={}, stdin=subprocess.DEVNULL, capture_output=True, timeout=10)
        require(result.returncode == 0 and time.time() < expires, INVALID)
        return body["controller"]
    except (Stop, KeyError, ValueError, TypeError, RecursionError):
        raise Stop(INVALID) from None


def bind(Setup, service, host, home, uid, identity, directory, pin, url, *, confirmation=None, resume=False):
    """Propose, bind or reconstruct. Return a Setup for the trusted driver.
    No signing, service startup, privilege change or network implementation."""
    require(service and service.get("origin") and service.get("trust"), "shared_service_unavailable")
    host.check()
    owner = installer(dict(uid=uid, installationId=identity, shipmentSha256=pin))
    require(type(resume) is bool and not (resume and confirmation is not None), CONFLICT)
    # The host driver retains a protected copy under its own trusted path.
    # The login's cache is for unprivileged verification and return only.
    directory = Path(directory)
    folder = directory.lstat()
    require(directory.resolve() == directory and stat.S_ISDIR(folder.st_mode)
            and folder.st_uid == os.geteuid() and not folder.st_mode & 0o022, "directory_unsafe")
    body, index, files = first.release(directory, pin, url)
    require(all(row.st_uid == os.geteuid() and not row.st_mode & 0o022 for row in files.values()),
            "shipment_file_unsafe")
    require(url == service["origin"] + "/install/v1/" + body["sourceHead"]
            and body["files"].get("service-interface.json") == hashlib.sha256(INTERFACE).hexdigest(),
            "shared_interface_mismatch")
    require(set(files) == {"shipment.json", *index["files"]}, "shipment_conflict")
    for name, row in index["files"].items():
        staged_file(directory, files, name, row["sha256"], row["size"])

    with first.draft_lock(home, uid, pin, url) as state:
        require(state and state["installationId"] == identity and state["draft"], first.UNSAFE)
        draft = state["draft"]
        setup = Setup(host, draft)
        require(all(body["files"].get(name) == expected for name, expected in setup.program().items()),
                "setup_program_not_from_this_release")
        root = setup.root
        journal = root / "steps.json"
        if resume:
            require(root.is_dir() and root.resolve() == root and journal.exists(), CONFLICT)
        else:
            require(not first.listeners() and not os.path.lexists(journal), CONFLICT)
            account = controller(host, service, state)
            select(setup, state, owner, directory, account)
            setup.confirm_site(confirmation)
            require(setup.site_approved, "site_consent_required")
        # Serialize distinct login homes as well as edits to this draft.
        setup.directory(host.setup, private=False)
        with first.closing_directory(host.setup) as parent:
            try:
                fcntl.flock(parent, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Stop("setup_already_running")
            require(set(host.setup.iterdir()) <= ({root, host.setup / "watcher.json"} if resume else {root}), CONFLICT)
            with setup.site_lock():
                if resume:
                    require(journal.is_file() and not journal.is_symlink(), CONFLICT)
                    saved = json.loads(journal.read_bytes(), object_pairs_hook=first.unique).get("choices", {})
                    require(saved.get("installer") == owner, "installer_mismatch")
                    select(setup, state, owner, directory, saved["shared"]["controller"])
                    setup.c["serviceUser"] = service_user(saved["serviceUser"])
                else:
                    require(not os.path.lexists(journal) and set(root.iterdir()) == {root / "lock"}
                            and not first.listeners(), CONFLICT)
                    setup.c["serviceUser"] = service_user(host.resident() or "pirate")
                setup.recorded(adopt=False)
                require(first.read(home / "draft.json", uid) == state, first.UNSAFE)
                if not resume:
                    setup.step("choices", lambda: setup.fixed)
                    setup.sync_steps()
                    os.fsync(parent)
                # The journal is authoritative. A lost reply or interrupted
                # publication recovers this view without another approval.
                view = root / "private-setup.json"
                pending = dict(state, unit=ATTENDED, stage="pending")
                if os.path.lexists(view):
                    require(first.read(view, first.ROOT_UID) == pending, CONFLICT)
                else:
                    require("attended" not in setup.done and "permanentStart" not in setup.done, CONFLICT)
                    setup.write(view, json.dumps(pending), 0o644)
                    setup.sync_steps()
                return setup


def select(setup, state, owner, directory, account):
    draft = state["draft"]
    setup.installer = owner
    setup.c = parse_choices(dict(schema="pirate.web2-host-setup/1", hostname=draft["hostname"],
                                 serverIpv4=draft["serverIpv4"], features=list(draft["features"]),
                                 shipment=dict(directory=str(directory), sha256=owner["shipmentSha256"]),
                                 shared=dict(controller=account, discussion=draft["comments"])))
