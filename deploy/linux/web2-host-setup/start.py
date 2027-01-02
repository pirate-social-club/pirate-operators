"""Host-only continuation of a confirmed shared installation.

The host supplies authenticated observations, never browser JSON. A release must
supply an independent evidence verifier before enabling the host watcher.
"""
import base64
from contextlib import contextmanager, redirect_stdout
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import secrets

from web2_host_setup_attended import ATTENDED
from web2_host_setup_base import Stop, require
from web2_host_setup_choices import pinned

IDENTITY = ("installationId", "origin", "communityId", "releaseSourceHead", "releaseArtifactDigest")
STATUS = "--private-setup-status"


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, allow_nan=False).encode()).hexdigest()


def same(row, expected, fields):
    return all(row[key] == expected[key] for key in fields)


def installer(row):
    require(type(row["uid"]) is int and row["uid"] > 0 and re.fullmatch("[a-f0-9]{32}", row["installationId"])
            and set(row) == {"uid", "installationId", "shipmentSha256"}, "installer_mismatch")
    pinned(row["shipmentSha256"])
    return row


@contextmanager
def locked(s, host, allow_missing=False):
    """Reuse Setup's site lock. Never create, adopt or repair an installation."""
    require(host is not None and "shared" in s.c and s.c["ports"]["front"] == 8789, "host_join_unavailable")
    require(s.root.is_dir() and s.root.resolve() == s.root, "setup_incomplete")
    s.directory(s.root, private=False)
    fd = os.open(s.root / "lock", os.O_RDWR | os.O_NOFOLLOW)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Stop("setup_already_running")
        s.done = {}
        s.recorded(adopt=False)
        yield reviewed(s, host, allow_missing)
    except (KeyError, TypeError, ValueError, AttributeError, IndexError, RecursionError):
        raise Stop("host_evidence_invalid") from None
    finally:
        os.close(fd)


def reviewed(s, host, allow_missing=False):
    d = s.done
    require(d.get("choices") == s.fixed and d["clear"] is True and d["ready"] is True and d["signed"] is True
            and d["units"] is True and s.state_owner() == s.id, "setup_incomplete")
    s.host = Path(d["prepare"]["host"])
    s.h.home = str(s.state)
    if not allow_missing or "attended" in d or "permanentStart" in d:
        output = Path(d["attended"]["output"])
        require(output.parent == s.root / "attended" and output.name.startswith("session-"), "attended_output_invalid")
    # Independently pinned at confirmation, including the verified shipment
    # and the exact funding accounts from compose. Never trust a draft here.
    review = host.verified(s)
    require(installer(review["installer"])["shipmentSha256"] == d["shipment"] == d["verify"]["shipmentSha256"]
            == s.fixed["shipment"] and d["verify"]["action"] == "verify"
            and review["installationId"] == s.id and review["origin"] == "https://" + s.c["hostname"]
            and review["controller"] == s.fixed["shared"]["controller"]
            and pinned(review["commitment"]) == d["review"] == d["prepare"]["commitment"]
            and pinned(review["consent"]) == d["consent"], "setup_confirmation_mismatch")
    identities = d["identities"]["identities"]
    require(review["communityId"] == identities["communityId"] and review["publisher"] == identities["addresses"]["publisher"]
            and re.fullmatch("[a-f0-9]{40}", review["releaseSourceHead"])
            and re.fullmatch("0x[a-f0-9]{64}", review["releaseArtifactDigest"]), "setup_identity_mismatch")
    for role, step in (("agent", "agent_unit"), ("web", "provisioned")):
        require(d[step]["unitName"] == s.units[role] and pinned(d[step]["unitSha256"]), "setup_unit_changed")
    return review


def view(s, host, review, before_attend=False):
    """The snapshot covers effective units, all cgroup PIDs and both TCP families."""
    v = host.snapshot(s)
    prefix, linux = s.h.tools(s.release)
    idle = before_attend and v["agent"] == v["web"] == v["attended"] == "inactive"
    require((v["agent"] == "active" or idle) and v["user"] == s.fixed["serviceUser"] and v["uid"] == v["gid"] == 1000
            and v["dropSha256"] == pinned(review["dropSha256"])
            and v["agentSha256"] == s.done["agent_unit"]["unitSha256"]
            and v["webSha256"] == s.done["provisioned"]["unitSha256"]
            and v["agentArgv"] == [*prefix, str(linux / "web2-host-agent-cli.ts"), "--action", "serve",
                                   "--config", str(s.host / "agent.json")]
            and v["argv"] == [*prefix, str(linux / "web2-service-boot.ts"), s.done["provisioned"]["installation"]],
            "setup_unit_changed")
    a, w = v["attended"], v["web"]
    require((a, w) in {("active", "inactive"), ("deactivating", "inactive"), ("inactive", "inactive"),
                       ("inactive", "activating"), ("inactive", "active")}, "service_state_conflict")
    require(v["unit"] == (ATTENDED if a != "inactive" else s.units["web"]), "setup_unit_changed")
    front = []
    for port, address, inode, holders in v["sockets"]:
        require(port in (80, 443, 8789, s.c["ports"]["inner"]) and type(inode) is int and inode > 0
                and holders and set(holders) <= set(v["pids"]), "port_not_held_by_site")
        if port == 8789:
            front.append(address)
    require(not front or front == ["127.0.0.1"], "setup_port_in_use")
    require(type(v["job"]) is bool, "service_state_conflict")
    return v


def inspect(s, review, v):
    report = s.node("web2-host-inspect-cli.ts", s.done["provisioned"]["installation"], installed=True)
    site = report["installation"]
    require(report["schema"] == "pirate.web2-host-inspect/1" and report["readOnly"] is True
            and same(site, review, ("origin", "installationId", "releaseSourceHead", "releaseArtifactDigest"))
            and site["communityId"] in (None, review["communityId"]), "installed_release_changed")
    journals = report["journals"]
    require(journals["upgradeJournal"]["present"] is False and journals["restoreJournal"]["present"] is False,
            "maintenance_in_progress")
    leases = report["leases"]
    lock, ops = leases["controlLock"], leases["operationLeases"]
    require(leases["maintenanceGuard"]["present"] is False, "maintenance_in_progress")
    if v["attended"] == v["web"] == "inactive":
        require(lock["present"] is False and ops == [] and not v["sockets"] and not v["pids"], "attended_not_released")
        return report, None
    holder = lock["holder"]
    require(lock["present"] is True and lock["ownerKind"] == "web2-service" and lock["installationIdMatch"] is True
            and holder["lifetime"] == "alive" and holder["uid"] == 1000 and holder["hostPid"] in v["pids"]
            and re.fullmatch("web2-service-[a-f0-9-]{36}", lock["operationId"])
            and len(ops) == 1 and ops[0]["installationIdMatch"] is True
            and same(ops[0], lock, ("holder", "operationId")), "service_lease_mismatch")
    return report, lock["operationId"]


def activation(s, review, proof, paths, report, now):
    """Cross-check the authenticated approval, applied restart, attach and health
    against independent local inspection and the durable read-attended receipt."""
    revision = 2 if "dance" in s.fixed["features"] else 1
    wizard = report["journals"]["wizardOriginal"]
    require(type(report["installation"]["generation"]) is int and report["installation"]["generation"] == 1
            and wizard["present"] is True
            and wizard["initializedMarkerPresent"] is True and wizard["markerValid"] is True
            and wizard["phase"] in ("registered", "funded", "running") and wizard["registrationState"] == "consumed"
            and wizard["hasReselection"] is False, "registration_unconfirmed")
    config = report["installation"]["configurationRevision"]
    require(same(proof, review, (*IDENTITY, "publisher", "controller", "commitment"))
            and proof["chainId"] == 6343 and type(proof["revision"]) is int and proof["revision"] == revision
            and pinned(proof["planDigest"]) and pinned(proof["activationDigest"])
            and (pinned(proof["practiceDigest"]) if revision == 2 else proof["practiceDigest"] is None),
            "activation_mismatch")
    require(report["installation"]["communityId"] == review["communityId"]
            and report["publisher"]["address"] == review["publisher"] and report["policy"]["activeAtInspection"] is True
            and report["policy"]["admission"]["activeAtInspection"] is True
            and type(config["activeRevision"]) is int and config["activeRevision"] == revision
            and config["planRevision"] == 1 and config["source"] == (
                "web2-private-practice-activation.json" if revision == 2 else "web2-original.json"), "active_revision_mismatch")
    grant = report["ownerWindow"]["activationGrant"]
    require(type(grant["validFrom"]) is int and type(grant["expiresAt"]) is int
            and grant["present"] is True and grant["status"] == "active" and grant["managedProfileGeneration"] == 1
            and same(grant, proof["grant"], ("validFrom", "expiresAt")) and grant["validFrom"] <= now < grant["expiresAt"],
            "grant_inactive")
    receipt = proof["delivery"]
    require(set(receipt) == {"commitment", "handbackDigest", "sealDigest", "recordDigest", "credentialDigest"}
            and all(re.fullmatch("0x[a-f0-9]{64}", d) for d in receipt.values()), "delivery_invalid")
    attached = dict(activationDigest=proof["activationDigest"], handbackDigest=receipt["handbackDigest"],
                    sealDigest=receipt["sealDigest"])
    require(proof["attached"] == proof["healthy"] == attached, "managed_health_unconfirmed")
    receiver, packet = paths
    actual = s.node("web2-managed-delivery-cli.ts", "--action", "read-attended", "--config", receiver,
                    "--packet", packet, "--commitment", receipt["handbackDigest"], "--seal-digest", receipt["sealDigest"],
                    installed=True)
    require(actual == receipt, "delivery_changed")


def funded(s, review):
    expected = {"publisher": review["publisher"]}
    if s.fixed["drawingSender"]:
        expected["drawing"] = s.done["identities"]["drawing"]["drawingWallet"]
    rows = s.balances()
    require(len(rows) == len(review["funding"]) == len(expected), "balance_missing")
    for row, account in zip(rows, review["funding"]):
        require(same(row, account, ("name", "address", "minimumWei"))
                and expected.pop(row["name"]) == row["address"] and row["chainId"] == 6343 and row["funded"] is True
                and re.fullmatch("[1-9][0-9]{0,30}", account["minimumWei"]) and re.fullmatch("[0-9]{1,78}", row["balanceWei"])
                and int(row["balanceWei"]) >= int(account["minimumWei"]), "balance_unconfirmed")


def save(s, phase, binding, operation):
    row = dict(phase=phase, binding=binding, attendedOperation=operation)
    if hasattr(s.h, "boot_id"):
        row["boot"] = s.h.boot_id()
    s.save("permanentStart", row)
    s.sync_steps()


def advance(s, host=None):
    """Reconcile on every wake and after each effect, taking the lock anew."""
    for _ in range(3):
        result = reconcile(s, host)
        if result is not None:
            return result
    return "starting"


def reconcile(s, host):
    with locked(s, host) as review:
        intent = s.done.get("permanentStart")
        phase = intent["phase"] if intent is not None else None
        v = view(s, host, review)
        reboot = (phase in ("starting", "dispatched", "ready") and v["web"] == "inactive"
                  and "boot" in intent and intent["boot"] != s.h.boot_id())
        if intent is not None and hasattr(s.h, "boot_id"):
            require(re.fullmatch("[0-9a-f]{32}", intent["boot"])
                    and (v["web"] == "inactive" or intent["boot"] == s.h.boot_id()), "start_state_conflict")
        require(phase != "stopping" or v["web"] == "inactive", "start_state_conflict")
        if phase == "stopping" and v["attended"] == "deactivating":
            return "stopping"
        if phase in ("starting", "dispatched") and (v["web"] == "activating" or v["job"]):
            return "starting"
        require(not v["job"] and phase in (None, "stopping", "starting", "dispatched", "ready")
                and (phase is not None or v["attended"] == "active")
                and (phase not in ("starting", "dispatched", "ready") or v["attended"] == "inactive")
                and (phase not in ("ready", "dispatched") or v["web"] == "active" or reboot), "start_state_conflict")
        status, proof, paths = host.activation(s)
        if status in ("confirmation_required", "activation_pending") and phase is None:
            return status
        require(status == "confirmed", "activation_unconfirmed")
        if v["web"] == "active" and not {80, 443, 8789} <= {p for p, *_ in v["sockets"]}:
            return "starting"
        report, operation = inspect(s, review, v)
        activation(s, review, proof, paths, report, host.clock())
        if operation:
            if v["web"] == "active" and report["application"]["status"] == "restarting":
                return "starting"
            require(report["application"]["status"] == "no_open_stop" and report["application"]["failure"] is None,
                    "application_not_ready")
        else:
            require(report["application"]["status"] == "not_running" and report["application"]["failure"] is None,
                    "application_not_ready")
        binding = digest([review, proof])
        require(intent is None or intent["binding"] == binding, "start_evidence_changed")
        funded(s, review)

        def unchanged():
            latest, live = inspect(s, review, v)
            require(live == operation and latest["application"] == report["application"]
                    and latest["journals"]["wizardOriginal"] == report["journals"]["wizardOriginal"]
                    and host.activation(s) == (status, proof, paths) and host.verified(s) == review
                    and digest([review, proof]) == binding and view(s, host, review) == v
                    and host.clock() < proof["grant"]["expiresAt"], "host_changed")

        if v["attended"] == "active":
            require(any(p == 8789 for p, *_ in v["sockets"]), "setup_port_in_use")
            if intent is None:
                save(s, "stopping", binding, operation)
            else:
                require(operation == intent["attendedOperation"], "attended_lease_changed")
            # This is the existing main-only SIGTERM and bounded wait, including
            # all socket checks. Suppress intermediate CLI success output.
            unchanged()
            with redirect_stdout(io.StringIO()):
                s.stop_attended()
        elif v["web"] == "active":
            require(operation != intent["attendedOperation"], "attended_lease_changed")
            public = host.public(s, operation)
            if public is None:
                return "starting"
            require(same(public, proof, (*IDENTITY, "revision")) and public["operationId"] == operation
                    and public["infrastructure"] == "provisioned" and public["signIn"] == "available"
                    and public["signedOut"] is True and public["ownerAccess"] is True, "public_readiness_unproved")
            unchanged()
            if phase != "ready":
                save(s, "ready", binding, intent["attendedOperation"])
            return "permanent_ready"
        else:
            require(v["web"] == v["attended"] == "inactive", "start_state_conflict")
            s.released()
            if phase == "stopping" or reboot:
                # A lost stop reply may leave only the private pairing file.
                # Never call stop again against a unit that could have changed.
                Path(s.done["attended"]["output"]).unlink(missing_ok=True)
                save(s, "starting", binding, intent["attendedOperation"])
            unchanged()
            s.released()
            s.h.root(["/usr/bin/systemctl", "start", s.units["web"]])
            save(s, "dispatched", binding, intent["attendedOperation"])


def reopen(s, host, caller, mode):
    """Host half of the existing local launcher. Return a link only over its private pipe."""
    with locked(s, host) as review:
        require(installer(caller) == review["installer"], "installer_mismatch")
        v = view(s, host, review)
        require(not v["job"] and "active" in (v["web"], v["attended"]), "pending_operation_conflict")
        report, operation = inspect(s, review, v)
        intent = s.done.get("permanentStart")
        if v["web"] == "active":
            require(intent and intent["phase"] == "ready" and intent["attendedOperation"] != operation
                    and (not hasattr(s.h, "boot_id") or intent["boot"] == s.h.boot_id())
                    and report["application"]["status"] == "no_open_stop"
                    and report["application"]["failure"] is None, "pending_operation_conflict")
            status, proof, paths = host.activation(s)
            require(status == "confirmed" and intent["binding"] == digest([review, proof]), "activation_unconfirmed")
            activation(s, review, proof, paths, report, host.clock())
        else:
            require(intent is None, "pending_operation_conflict")
        require(view(s, host, review) == v, "port_not_held_by_site")
        if mode == STATUS:
            return dict(caller, state="resume", listeners=sorted(
                [dict(port=p, inode=i) for p, _, i, _ in v["sockets"] if p in (80, 443)], key=lambda row: (row["port"], row["inode"])))
        require(mode == "--resume", "read_only_page_unavailable")
        require(any(p == 8789 for p, *_ in v["sockets"]), "setup_port_in_use")
        code = secrets.token_bytes(32)
        pin = hashlib.sha256(code).hexdigest()
        request = dict(schema="pirate.web2-owner-link/1", installationId=s.id, codeSha256=pin)
        with host.owner_request(request) as answer:
            require(answer["codeSha256"] == pin and answer["localhost"] is True
                    and type(answer["expiresAt"]) is int and answer["expiresAt"] > host.clock()*1000, "owner_link_refused")
            require(inspect(s, review, v)[1] == operation and view(s, host, review) == v, "port_not_held_by_site")
        return "http://localhost:8789/#" + base64.urlsafe_b64encode(code).decode().rstrip("=")
