"""Read-only public and local owner readiness verification for a first ordinary-domain install."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import socket
import ssl
import stat

from web2_host_setup_base import Stop, require
from web2_host_setup_choices import choice_object
from web2_host_setup_units import OPEN_SHA256

HEX40 = re.compile(r"^[0-9a-f]{40}$")
HEX64_0X = re.compile(r"^0x[0-9a-f]{64}$")
ADDR = re.compile(r"^0x[0-9a-f]{40}$")
OPERATION_ID = re.compile(r"^web2-service-[a-f0-9-]{36}$")

MAX_RECORD_BYTES = 16 * 1024 * 1024
MAX_CONFIG_BYTES = 256 * 1024
MAX_HEALTH_BYTES = 64 * 1024
MAX_PUBLIC_BYTES = 1024 * 1024
MAX_OWNER_BYTES = 64 * 1024
MAX_COMMAND_BYTES = 1024 * 1024

TRANSIENT_STATUSES = (502, 503)
PAIRING_TITLE = "<title>Enter your setup code</title>"
PAIRING_FORM = '<form method="post" action="/pair">'


class _Pending(Exception):
    """Raised when the permanent service is still starting or warming up."""


def _is_int(value):
    return type(value) is int


def _parse_json(raw):
    try:
        parsed = json.loads(raw.decode("utf-8"), object_pairs_hook=choice_object)
    except (UnicodeDecodeError, ValueError, Stop, RecursionError):
        return None
    return parsed if isinstance(parsed, dict) else None


def _read_private_json(path, *, max_bytes=MAX_RECORD_BYTES):
    """Read a canonical, non-symlink, non-group/world-writable JSON object file."""
    path = Path(path)
    try:
        require(path.is_absolute() and path.resolve() == path, "public_readiness_unproved")
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        raise Stop("public_readiness_unproved") from None
    try:
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                    and not info.st_mode & 0o022 and info.st_size <= max_bytes,
                    "public_readiness_unproved")
            raw = stream.read(max_bytes + 1)
            require(len(raw) <= max_bytes, "public_readiness_unproved")
    except OSError:
        raise Stop("public_readiness_unproved") from None
    parsed = _parse_json(raw)
    require(parsed is not None, "public_readiness_unproved")
    return parsed


def _https_get(hostname, port, path, *, ca_file=None, timeout=10.0, max_bytes=MAX_CONFIG_BYTES):
    """Bounded read-only local HTTPS GET to 127.0.0.1 with strict TLS verification and SNI."""
    try:
        ctx = ssl.create_default_context(cafile=str(ca_file) if ca_file else None)
    except (OSError, ssl.SSLError):
        raise Stop("public_readiness_unproved") from None
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.check_hostname = True
    ctx.verify_mode = ssl.CERT_REQUIRED
    conn = None
    try:
        raw = socket.create_connection(("127.0.0.1", port), timeout=timeout)
        try:
            sock = ctx.wrap_socket(raw, server_hostname=hostname)
        except ssl.SSLCertVerificationError:
            raw.close()
            raise Stop("public_readiness_unproved") from None
        except (ssl.SSLError, OSError):
            raw.close()
            raise _Pending() from None
        conn = http.client.HTTPSConnection(hostname, port, timeout=timeout, context=ctx)
        conn.sock = sock
        conn.request("GET", path, headers={"Host": hostname, "Accept": "application/json"})
        resp = conn.getresponse()
        body = resp.read(max_bytes + 1)
        if len(body) > max_bytes:
            raise Stop("public_readiness_unproved")
        if resp.status in TRANSIENT_STATUSES:
            raise _Pending()
        return resp.status, body
    except (ConnectionError, TimeoutError, socket.timeout, http.client.RemoteDisconnected):
        raise _Pending() from None
    except (OSError, http.client.HTTPException):
        raise Stop("public_readiness_unproved") from None
    finally:
        if conn is not None:
            try:
                conn.close()
            except OSError:
                pass


def _inspect_local(s, operation):
    """Verify independent local host inspection, active lease, and running application state."""
    prov = s.done.get("provisioned") if isinstance(getattr(s, "done", None), dict) else None
    require(isinstance(prov, dict) and isinstance(prov.get("installation"), str) and bool(prov["installation"]),
            "public_readiness_unproved")
    install_path = prov["installation"]
    report = s.node("web2-host-inspect-cli.ts", install_path, installed=True)
    require(isinstance(report, dict) and report.get("schema") == "pirate.web2-host-inspect/1"
            and report.get("readOnly") is True, "public_readiness_unproved")

    app = report.get("application")
    require(isinstance(app, dict), "public_readiness_unproved")
    if app.get("status") == "restarting":
        raise _Pending()
    require(app.get("status") == "no_open_stop" and app.get("failure") is None, "public_readiness_unproved")

    site = report.get("installation")
    require(isinstance(site, dict), "public_readiness_unproved")
    expected_origin = "https://" + s.c["hostname"]
    require(site.get("installationId") == s.id
            and site.get("origin") == expected_origin
            and _is_int(site.get("generation")) and site["generation"] == 1
            and isinstance(site.get("communityId"), str) and HEX64_0X.fullmatch(site["communityId"])
            and isinstance(site.get("releaseSourceHead"), str) and HEX40.fullmatch(site["releaseSourceHead"])
            and isinstance(site.get("releaseArtifactDigest"), str) and HEX64_0X.fullmatch(site["releaseArtifactDigest"]),
            "public_readiness_unproved")

    cfg_rev = site.get("configurationRevision")
    require(isinstance(cfg_rev, dict) and _is_int(cfg_rev.get("activeRevision"))
            and cfg_rev["activeRevision"] in (1, 2)
            and _is_int(cfg_rev.get("planRevision")) and cfg_rev["planRevision"] == 1
            and cfg_rev.get("source") == (
                "web2-private-practice-activation.json" if cfg_rev["activeRevision"] == 2 else "web2-original.json"
            ), "public_readiness_unproved")

    publisher = report.get("publisher")
    require(isinstance(publisher, dict) and isinstance(publisher.get("address"), str)
            and ADDR.fullmatch(publisher["address"]), "public_readiness_unproved")

    journals = report.get("journals")
    require(isinstance(journals, dict)
            and isinstance(journals.get("upgradeJournal"), dict) and journals["upgradeJournal"].get("present") is False
            and isinstance(journals.get("restoreJournal"), dict) and journals["restoreJournal"].get("present") is False,
            "public_readiness_unproved")

    leases = report.get("leases")
    require(isinstance(leases, dict)
            and isinstance(leases.get("maintenanceGuard"), dict)
            and leases["maintenanceGuard"].get("present") is False, "public_readiness_unproved")
    lock = leases.get("controlLock")
    ops = leases.get("operationLeases")
    require(isinstance(lock, dict) and lock.get("present") is True
            and lock.get("ownerKind") == "web2-service"
            and lock.get("installationIdMatch") is True
            and lock.get("operationId") == operation, "public_readiness_unproved")
    holder = lock.get("holder")
    require(isinstance(holder, dict) and holder.get("lifetime") == "alive"
            and _is_int(holder.get("uid")) and holder["uid"] == 1000
            and _is_int(holder.get("hostPid")) and holder["hostPid"] > 1, "public_readiness_unproved")
    require(isinstance(ops, list) and len(ops) == 1 and isinstance(ops[0], dict)
            and ops[0].get("installationIdMatch") is True
            and ops[0].get("operationId") == operation
            and ops[0].get("holder") == holder, "public_readiness_unproved")

    return {
        "installPath": install_path,
        "installationId": site["installationId"],
        "origin": site["origin"],
        "communityId": site["communityId"],
        "releaseSourceHead": site["releaseSourceHead"],
        "releaseArtifactDigest": site["releaseArtifactDigest"],
        "revision": cfg_rev["activeRevision"],
        "publisher": publisher["address"],
    }


def _read_verified_plan_profile(local, expected_controller):
    """Read the verified local bootstrap, binding policy, install plan, and admission chain.

    Binds the bytes32 on-chain installationId (distinct from the host slug), planId,
    and APPLICATION_PROFILE_HASH to the exact signed release and active local records
    already verified by web2-host-inspect-cli.ts.
    """
    install_file = Path(local["installPath"])
    install_doc = _read_private_json(install_file)
    require(install_doc.get("schema") == "pirate.web2-local-installation/1"
            and set(install_doc) == {"schema", "release", "trust", "runtimeProfileFile"},
            "public_readiness_unproved")
    rel_rec = install_doc.get("release")
    rel_body = rel_rec.get("body") if isinstance(rel_rec, dict) else None
    require(isinstance(rel_body, dict)
            and rel_body.get("sourceHead") == local["releaseSourceHead"]
            and rel_body.get("artifactDigest") == local["releaseArtifactDigest"]
            and isinstance(rel_body.get("sourceDigest"), str)
            and HEX64_0X.fullmatch(rel_body["sourceDigest"]), "public_readiness_unproved")
    runtime_path = install_doc.get("runtimeProfileFile")
    require(isinstance(runtime_path, str) and bool(runtime_path), "public_readiness_unproved")
    runtime_doc = _read_private_json(runtime_path, max_bytes=MAX_CONFIG_BYTES)
    require(runtime_doc.get("schema") == "pirate.linux-web2-runtime/1"
            and runtime_doc.get("installationId") == local["installationId"]
            and _is_int(runtime_doc.get("frontPort")) and runtime_doc["frontPort"] == 8789,
            "public_readiness_unproved")

    backend = _read_private_json(install_file.parent / "service-secrets" / "backend.json")
    require(backend.get("schema") == "pirate.production-web2-bootstrap/1"
            and backend.get("installationId") == local["installationId"]
            and backend.get("bootstrap") == install_doc["release"]
            and backend.get("trust") == install_doc["trust"], "public_readiness_unproved")
    bp_rec = backend.get("bindingPolicy")
    policy = bp_rec.get("body") if isinstance(bp_rec, dict) else None
    require(isinstance(policy, dict)
            and policy.get("schema") == "pirate.web2-runtime-binding-policy/1"
            and policy.get("installationId") == local["installationId"]
            and policy.get("bootstrapArtifactDigest") == local["releaseArtifactDigest"]
            and policy.get("bootstrapSourceDigest") == rel_body["sourceDigest"]
            and isinstance(policy.get("bindingDirectory"), str)
            and isinstance(policy.get("currentAdmissionFile"), str), "public_readiness_unproved")
    graph = policy.get("graph")
    state_roots = graph.get("stateRoots") if isinstance(graph, dict) else None
    bindings = graph.get("applicationBindings") if isinstance(graph, dict) else None
    require(isinstance(graph, dict) and graph.get("installationId") == local["installationId"]
            and isinstance(state_roots, dict)
            and state_roots.get("configuration") == policy["bindingDirectory"]
            and isinstance(bindings, list), "public_readiness_unproved")
    profile_entries = [b for b in bindings if isinstance(b, dict) and b.get("name") == "APPLICATION_PROFILE_HASH"]
    require(len(profile_entries) == 1
            and isinstance(profile_entries[0].get("text"), str)
            and HEX64_0X.fullmatch(profile_entries[0]["text"]), "public_readiness_unproved")
    profile_hash = profile_entries[0]["text"]

    original = _read_private_json(Path(policy["bindingDirectory"]) / "web2-original.json")
    plan = original.get("body")
    require(isinstance(plan, dict)
            and plan.get("schema") == "pirate.linux-web2-install-plan/1"
            and plan.get("installationId") == local["installationId"]
            and _is_int(plan.get("generation")) and plan["generation"] == 1
            and plan.get("releaseArtifactDigest") == local["releaseArtifactDigest"]
            and plan.get("hostFingerprint") == policy.get("hostFingerprint")
            and plan.get("durableScope") == graph.get("durableScope")
            and isinstance(plan.get("planId"), str) and bool(plan["planId"].strip()),
            "public_readiness_unproved")
    plan_id = plan["planId"]
    draft = plan.get("draft")
    deployment = draft.get("deployment") if isinstance(draft, dict) else None
    enrollment = draft.get("enrollment") if isinstance(draft, dict) else None
    plan_cfg = draft.get("configuration") if isinstance(draft, dict) else None
    require(isinstance(deployment, dict) and deployment.get("planId") == plan_id
            and isinstance(enrollment, dict)
            and isinstance(enrollment.get("installationId"), str)
            and HEX64_0X.fullmatch(enrollment["installationId"])
            and enrollment["installationId"] != local["installationId"]
            and enrollment.get("communityId") == local["communityId"]
            and isinstance(plan_cfg, dict)
            and plan_cfg.get("schema") == "pirate.community-config/4"
            and _is_int(plan_cfg.get("chainId")) and plan_cfg["chainId"] == 6343
            and plan_cfg.get("installationId") == enrollment["installationId"]
            and plan_cfg.get("communityId") == local["communityId"]
            and plan_cfg.get("publisher") == local["publisher"]
            and isinstance(plan_cfg.get("app"), dict)
            and plan_cfg["app"].get("origin") == local["origin"], "public_readiness_unproved")
    if expected_controller is not None:
        require(plan_cfg.get("controller") == expected_controller, "public_readiness_unproved")
    chain_installation_id = enrollment["installationId"]

    admission_file = Path(policy["currentAdmissionFile"])
    admission = _read_private_json(admission_file)
    adm = admission.get("body")
    require(isinstance(adm, dict)
            and adm.get("schema") == "pirate.linux-web2-host-admission/1"
            and adm.get("installationId") == local["installationId"]
            and adm.get("communityId") == local["communityId"]
            and adm.get("directoryInstallationId") == chain_installation_id, "public_readiness_unproved")

    if local["revision"] == 2:
        pp_rec = _read_private_json(admission_file.parent / "web2-private-practice-activation.json")
        pp = pp_rec.get("body")
        require(isinstance(pp, dict)
                and pp.get("schema") == "pirate.web2-private-practice-activation/1"
                and pp.get("installationId") == local["installationId"]
                and pp.get("communityId") == local["communityId"]
                and pp.get("planId") == plan_id
                and _is_int(pp.get("configurationRevision")) and pp["configurationRevision"] == 2,
                "public_readiness_unproved")

    return {
        "chainInstallationId": chain_installation_id,
        "planId": plan_id,
        "profileHash": profile_hash,
    }


def _check_public_config(hostname, port, ca_file, timeout, local, expected, expected_controller):
    """Verify /.well-known/pirate-community.json matches local identity, chain installationId, and revision."""
    status, body = _https_get(
        hostname, port, "/.well-known/pirate-community.json",
        ca_file=ca_file, timeout=timeout, max_bytes=MAX_CONFIG_BYTES,
    )
    require(status == 200, "public_readiness_unproved")
    cfg = _parse_json(body)
    require(cfg is not None and cfg.get("schema") == "pirate.community-config/4"
            and _is_int(cfg.get("chainId")) and cfg["chainId"] == 6343
            and cfg.get("installationId") == expected["chainInstallationId"]
            and cfg.get("communityId") == local["communityId"]
            and _is_int(cfg.get("configurationRevision")) and cfg["configurationRevision"] == local["revision"]
            and cfg.get("publisher") == local["publisher"]
            and isinstance(cfg.get("app"), dict) and cfg["app"].get("origin") == local["origin"],
            "public_readiness_unproved")
    if expected_controller is not None:
        require(cfg.get("controller") == expected_controller, "public_readiness_unproved")


def _check_health(hostname, port, ca_file, timeout, expected):
    """Read application health from GET /health and bind planId and profileHash to the active release."""
    status, body = _https_get(
        hostname, port, "/health",
        ca_file=ca_file, timeout=timeout, max_bytes=MAX_HEALTH_BYTES,
    )
    require(status == 200, "public_readiness_unproved")
    health = _parse_json(body)
    require(health is not None and health.get("schema") == "pirate.community-application/1"
            and health.get("planId") == expected["planId"]
            and health.get("profileHash") == expected["profileHash"]
            and isinstance(health.get("infrastructure"), str)
            and isinstance(health.get("signIn"), str), "public_readiness_unproved")
    return health["infrastructure"], health["signIn"]


def _check_signed_out(hostname, port, ca_file, timeout, expected_community_id):
    """Verify anonymous signed-out reads against /api/public/community and /api/feed."""
    status, body = _https_get(
        hostname, port, "/api/public/community",
        ca_file=ca_file, timeout=timeout, max_bytes=MAX_PUBLIC_BYTES,
    )
    if status != 200:
        return False
    community = _parse_json(body)
    if not (community is not None
            and community.get("communityId") == expected_community_id
            and isinstance(community.get("name"), str)
            and isinstance(community.get("posts"), list)):
        return False

    status, body = _https_get(
        hostname, port, "/api/feed",
        ca_file=ca_file, timeout=timeout, max_bytes=MAX_PUBLIC_BYTES,
    )
    if status != 200:
        return False
    feed = _parse_json(body)
    return bool(feed is not None
                and feed.get("schema") == "pirate.community-feed/1"
                and feed.get("communityId") == expected_community_id
                and isinstance(feed.get("posts"), list))


def _check_owner_command(host):
    """Independently verify the pinned host-side community-open command."""
    commands = getattr(host, "commands", None)
    if commands is None:
        return False
    path = Path(commands) / "community-open"
    try:
        if not (path.is_absolute() and path.resolve() == path):
            return False
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return False
    try:
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not (stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                    and info.st_uid == os.geteuid() and not info.st_mode & 0o022
                    and info.st_size <= MAX_COMMAND_BYTES):
                return False
            data = stream.read(MAX_COMMAND_BYTES + 1)
            if len(data) > MAX_COMMAND_BYTES:
                return False
            return hashlib.sha256(data).hexdigest() == OPEN_SHA256
    except OSError:
        return False


def _check_owner_access(host, front_port, *, timeout=10.0):
    """Read-only verification of local owner access on 127.0.0.1:8789 plus pinned community-open.

    Never sends POST /owner-link or POST /pair, never logs in, and never mints a link.
    Because GET / returns identical responses whether ownerLink is enabled or not,
    a 403 operator_authorization_required alone is insufficient; the pinned local
    community-open command and signed release runtime binding are also required.
    """
    if not _check_owner_command(host):
        return False
    conn = http.client.HTTPConnection("127.0.0.1", front_port, timeout=timeout)
    try:
        conn.request("GET", "/", headers={"Host": f"localhost:{front_port}"})
        resp = conn.getresponse()
        body = resp.read(MAX_OWNER_BYTES + 1)
        if len(body) > MAX_OWNER_BYTES:
            return False
        cc_tokens = {token.strip().lower() for token in (resp.getheader("Cache-Control") or "").split(",")}
        ref_policy = (resp.getheader("Referrer-Policy") or "").strip().lower()
        if "no-store" not in cc_tokens or ref_policy != "same-origin":
            return False
        content_type = (resp.getheader("Content-Type") or "").split(";", 1)[0].strip().lower()
        if resp.status == 200 and content_type == "text/html":
            text = body.decode("utf-8", errors="strict")
            return PAIRING_TITLE in text and PAIRING_FORM in text
        if resp.status == 403 and content_type == "application/json":
            row = _parse_json(body)
            return row == {"error": "operator_authorization_required"}
        return False
    except (OSError, http.client.HTTPException, UnicodeDecodeError):
        return False
    finally:
        try:
            conn.close()
        except OSError:
            pass


def public(host, s, operation, *, https_port=443, front_port=None, timeout=10.0):
    """Verify public and local owner readiness for a first ordinary-domain permanent install."""
    require("hostnameMode" not in s.c and "returning" not in s.c
            and isinstance(s.c.get("hostname"), str) and bool(s.c["hostname"])
            and isinstance(s.c.get("ports"), dict) and s.c["ports"].get("front") == 8789
            and isinstance(operation, str) and OPERATION_ID.fullmatch(operation),
            "public_readiness_unproved")
    hostname = s.c["hostname"]
    ca_file = getattr(host, "public_ca", None)
    owner_port = 8789 if front_port is None else front_port
    shared = s.c.get("shared")
    expected_controller = shared.get("controller") if isinstance(shared, dict) else None
    if expected_controller is not None:
        require(isinstance(expected_controller, str) and ADDR.fullmatch(expected_controller),
                "public_readiness_unproved")

    try:
        local = _inspect_local(s, operation)
        expected = _read_verified_plan_profile(local, expected_controller)
        _check_public_config(hostname, https_port, ca_file, timeout, local, expected, expected_controller)
        infrastructure, sign_in = _check_health(hostname, https_port, ca_file, timeout, expected)
        signed_out = _check_signed_out(hostname, https_port, ca_file, timeout, local["communityId"])
    except _Pending:
        return None

    owner_access = _check_owner_access(host, owner_port, timeout=timeout)
    return {
        "installationId": local["installationId"],
        "origin": local["origin"],
        "communityId": local["communityId"],
        "releaseSourceHead": local["releaseSourceHead"],
        "releaseArtifactDigest": local["releaseArtifactDigest"],
        "revision": local["revision"],
        "operationId": operation,
        "infrastructure": infrastructure,
        "signIn": sign_in,
        "signedOut": signed_out,
        "ownerAccess": owner_access,
    }
