"""Host-side join for the private installer. No browser commands or paths.

The host driver independently verifies the installer UID, retained shipment
and pinned launcher. Only that driver may supply the observation transport
and request confirmation. A draft or an owner link grants no host authority.
"""
import base64
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import signal
import stat
import subprocess
import tempfile
import time

from web2_host_setup_attended import ATTENDED
from web2_host_setup_base import require, sha256, Stop
from web2_host_setup_choices import closed, parse_choices, service_user
import web2_host_setup_first_run as first
from web2_host_setup_release import CADDY
from web2_host_setup_space import staged_file
from web2_host_setup_start import installer

INVALID = "site_evidence_invalid"
CONFLICT = "pending_operation_conflict"
INTERFACE = (b'{"schema":"pirate.vps-service-interface/1","publishing":"pirate-managed-web2/1",'
             b'"recognition":"pirate.recognition-collector/1"}\n')
CURL = ("/usr/bin/curl", "-q", "-fsS", "--proto", "=https")
SITE_EVIDENCE_LIMIT = 65536
DEFAULT_ACME_CA = "https://acme-v02.api.letsencrypt.org/directory"
CHALLENGE_PATH = "/.well-known/pirate-site-challenge"
HEX64 = re.compile(r"[0-9a-f]{64}")
HOSTNAME = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+")


def compact_json(value):
    return json.dumps(value, separators=(",", ":"), allow_nan=False).encode("utf-8")


def post_json(origin, path, payload, *, limit=SITE_EVIDENCE_LIMIT, timeout=30):
    """Exact no-redirect compact-JSON HTTPS POST for site-evidence routes."""
    require(isinstance(origin, str) and re.fullmatch(r"https://[A-Za-z0-9.-]+(:[0-9]+)?", origin)
            and path in ("/v1/site-evidence", "/v1/site-evidence/login", "/v1/site-evidence/logout"), INVALID)
    body = compact_json(payload)
    require(len(body) <= 16384, INVALID)
    with subprocess.Popen([*CURL, "--max-time", str(timeout), "-X", "POST",
                           "-H", "Content-Type: application/json",
                           "-H", "Cache-Control: no-cache",
                           "--data-binary", "@-",
                           "--write-out", "%{http_code}",
                           origin + path],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env={}) as request:
        try:
            request.stdin.write(body)
            request.stdin.close()
        except BrokenPipeError:
            pass
        data = request.stdout.read(limit + 4)
        if len(data) > limit + 3:
            request.kill()
            return None
        if request.wait() == 0 and data.endswith(b"200"):
            try:
                return json.loads(data[:-3], object_pairs_hook=first.unique)
            except (ValueError, RecursionError):
                return None
    return None


def site_evidence_login(service, payload):
    return post_json(service["origin"], "/v1/site-evidence/login", payload)


def site_evidence_logout(service, payload):
    return post_json(service["origin"], "/v1/site-evidence/logout", payload)


def site_evidence_request(service, request):
    return post_json(service["origin"], "/v1/site-evidence", request)


def site_request(service, state):
    name = state["draft"]["hostname"]
    require(not name.endswith((".eth", ".localhost")), "web2_name_required")
    return dict(schema="pirate.web2-site-request/1", chainId=6343, audience=service["origin"],
                nonce=secrets.token_hex(32), origin="https://" + name, hostnameMode="web2", **state)


def parse_site_challenges(raw, request):
    try:
        body = closed(raw, ("schema", "requestSha256", "controller", "issuedAt", "expiresAt", "dns", "http", "https"))
        expected_request = digest(request).hex()
        name = request["draft"]["hostname"]
        dns = closed(body["dns"], ("recordType", "name", "value"))
        http_c = closed(body["http"], ("url", "value"))
        https_c = closed(body["https"], ("url", "value"))
        issued, expires = body["issuedAt"], body["expiresAt"]
        require(body["schema"] == "pirate.web2-site-challenges/1"
                and body["requestSha256"] == expected_request
                and re.fullmatch("0x(?!0{40})[0-9a-f]{40}", body["controller"])
                and type(issued) is int and type(expires) is int and issued < expires <= issued + 300
                and dns["recordType"] == "TXT" and dns["name"] == "_pirate-site." + name
                and HEX64.fullmatch(dns["value"])
                and http_c["url"] == f"http://{name}{CHALLENGE_PATH}" and HEX64.fullmatch(http_c["value"])
                and https_c["url"] == f"https://{name}{CHALLENGE_PATH}" and HEX64.fullmatch(https_c["value"]),
                INVALID)
        return body
    except (Stop, KeyError, ValueError, TypeError):
        raise Stop(INVALID) from None


def render_challenge_caddyfile(*, hostname, http_value, https_value, data_directory,
                               acme_ca=DEFAULT_ACME_CA, acme_ca_root=None,
                               http_port=80, https_port=443, bind_address=None):
    """Render a minimal challenge-only Caddyfile. Never enables the app or
    self-signed TLS; reuses persistent ACME account and certificate storage."""
    require(isinstance(hostname, str) and len(hostname) <= 200 and HOSTNAME.fullmatch(hostname)
            and not hostname.endswith((".eth", ".localhost")), "web2_name_required")
    require(isinstance(http_value, str) and HEX64.fullmatch(http_value)
            and isinstance(https_value, str) and HEX64.fullmatch(https_value), INVALID)
    require(isinstance(acme_ca, str) and re.fullmatch(r"https://[^\s\"']+", acme_ca), INVALID)
    require(type(http_port) is int and 1 <= http_port <= 65535
            and type(https_port) is int and 1 <= https_port <= 65535 and http_port != https_port, INVALID)
    data_dir = str(Path(data_directory))
    require(data_dir.startswith("/") and "\n" not in data_dir and '"' not in data_dir, INVALID)
    root_line = ""
    if acme_ca_root is not None:
        ca_root = str(Path(acme_ca_root))
        require(ca_root.startswith("/") and "\n" not in ca_root and '"' not in ca_root, INVALID)
        root_line = f"\n  acme_ca_root {json.dumps(ca_root)}"
    bind_line = ""
    if bind_address is not None:
        require(isinstance(bind_address, str) and re.fullmatch(r"[0-9a-fA-F.:]+", bind_address), INVALID)
        bind_line = f"\n  bind {bind_address}"
    return (
        "{\n"
        "  admin off\n"
        "  persist_config off\n"
        "  auto_https disable_redirects\n"
        "  skip_install_trust\n"
        "  grace_period 5s\n"
        f"  http_port {http_port}\n"
        f"  https_port {https_port}\n"
        f"  storage file_system {json.dumps(data_dir)}\n"
        f"  acme_ca {json.dumps(acme_ca)}{root_line}\n"
        "  servers {\n"
        "    strict_sni_host on\n"
        "  }\n"
        "}\n"
        f"http://{hostname} {{{bind_line}\n"
        "  @challenge {\n"
        "    method GET\n"
        f"    path {CHALLENGE_PATH}\n"
        "  }\n"
        "  handle @challenge {\n"
        "    header Cache-Control no-store\n"
        '    header Content-Type "text/plain; charset=utf-8"\n'
        f"    respond {json.dumps(http_value)} 200\n"
        "  }\n"
        "  handle {\n"
        "    respond 404\n"
        "  }\n"
        "}\n"
        f"https://{hostname} {{{bind_line}\n"
        "  tls {\n"
        "    protocols tls1.3\n"
        "  }\n"
        "  @challenge {\n"
        "    method GET\n"
        f"    path {CHALLENGE_PATH}\n"
        "  }\n"
        "  handle @challenge {\n"
        "    header Cache-Control no-store\n"
        '    header Content-Type "text/plain; charset=utf-8"\n'
        f"    respond {json.dumps(https_value)} 200\n"
        "  }\n"
        "  handle {\n"
        "    respond 404\n"
        "  }\n"
        "}\n"
    )


def _proc_start_ticks(pid):
    try:
        return Path(f"/proc/{pid}/stat").read_text().rpartition(")")[2].split()[19]
    except (OSError, IndexError):
        return None


def _reap_stale_challenge(pid_file):
    if not os.path.lexists(pid_file):
        return
    try:
        saved = json.loads(pid_file.read_bytes(), object_pairs_hook=first.unique)
        pid = saved.get("pid")
        ticks = saved.get("startTicks")
        if type(pid) is int and pid > 1 and isinstance(ticks, str) and _proc_start_ticks(pid) == ticks:
            os.kill(pid, signal.SIGTERM)
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline and _proc_start_ticks(pid) == ticks:
                time.sleep(0.05)
            if _proc_start_ticks(pid) == ticks:
                os.kill(pid, signal.SIGKILL)
                deadline = time.monotonic() + 2.0
                while time.monotonic() < deadline and _proc_start_ticks(pid) == ticks:
                    time.sleep(0.05)
    except (OSError, ValueError, Stop, TypeError):
        pass
    finally:
        pid_file.unlink(missing_ok=True)


def _ensure_private_dir(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.lstat()
    require(path.resolve() == path and stat.S_ISDIR(info.st_mode)
            and info.st_uid == os.geteuid() and not info.st_mode & 0o077, "directory_unsafe")
    return path


def verify_pinned_caddy(caddy_path, *, expected_sha256=CADDY):
    path = Path(caddy_path)
    info = path.lstat()
    require(path.resolve() == path and stat.S_ISREG(info.st_mode)
            and info.st_uid == os.geteuid() and info.st_nlink == 1
            and not info.st_mode & 0o022, "caddy_file_unsafe")
    require(sha256(path) == expected_sha256, "caddy_digest_mismatch")
    return path


def challenge_state_dir(host, hostname):
    site = hostname.replace(".", "-")
    base = Path(host.library) / "site-challenge"
    _ensure_private_dir(base)
    return _ensure_private_dir(base / site)


def pending_request_path(host, hostname):
    return challenge_state_dir(host, hostname) / "pending-request.json"


def clear_pending_request(host, hostname):
    pending_request_path(host, hostname).unlink(missing_ok=True)


def _write_pending_request(path, row):
    fd, temp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            json.dump(row, out, separators=(",", ":"), allow_nan=False)
            out.flush()
            os.fchmod(fd, 0o600)
            os.fsync(fd)
        os.replace(temp, path)
    finally:
        Path(temp).unlink(missing_ok=True)


def pending_site_request(host, service, state, *, reset=False):
    """Keep one pending request nonce for an unchanged (service, draft, installation)
    so a fresh login after timeout preserves the exact DNS TXT digest. Any draft,
    hostname, installation, service, sign-out, or controller change replaces it."""
    hostname = state["draft"]["hostname"]
    path = pending_request_path(host, hostname)
    state_digest = digest([service["origin"], state]).hex()
    if not reset and os.path.lexists(path):
        try:
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
                info = os.fstat(stream.fileno())
                require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.geteuid()
                        and not info.st_mode & 0o077 and info.st_size <= 8192, INVALID)
                saved = json.loads(stream.read(8193), object_pairs_hook=first.unique)
            closed(saved, ("stateDigest", "request", "controller"))
            req = saved["request"]
            ctrl = saved["controller"]
            expected_base = site_request(service, state)
            if (saved["stateDigest"] == state_digest
                    and isinstance(req, dict) and isinstance(req.get("nonce"), str) and HEX64.fullmatch(req["nonce"])
                    and {k: v for k, v in req.items() if k != "nonce"} == {k: v for k, v in expected_base.items() if k != "nonce"}
                    and (ctrl is None or (isinstance(ctrl, str) and re.fullmatch("0x(?!0{40})[0-9a-f]{40}", ctrl)))):
                return json.loads(json.dumps(req)), ctrl
        except (OSError, Stop, ValueError, KeyError, TypeError, RecursionError):
            pass
    path.unlink(missing_ok=True)
    fresh_request = site_request(service, state)
    _write_pending_request(path, {"stateDigest": state_digest, "request": fresh_request, "controller": None})
    return json.loads(json.dumps(fresh_request)), None


def save_pending_request(host, service, state, request, controller_address):
    path = pending_request_path(host, state["draft"]["hostname"])
    state_digest = digest([service["origin"], state]).hex()
    _write_pending_request(path, {
        "stateDigest": state_digest,
        "request": json.loads(json.dumps(request)),
        "controller": controller_address,
    })


def sign_out_site_evidence(host, service, state, logout_payload):
    """Revoke active login at the issuer and cancel the pending host request
    so a subsequent attempt must generate a fresh nonce and challenge."""
    post = getattr(host, "site_evidence_post", None)
    require(callable(post), "site_evidence_unavailable")
    try:
        return post(service["origin"], "/v1/site-evidence/logout", logout_payload)
    finally:
        clear_pending_request(host, state["draft"]["hostname"])


@contextmanager
def challenge_caddy(host, *, caddy_path, hostname, http_value, https_value,
                    acme_ca=DEFAULT_ACME_CA, acme_ca_root=None,
                    http_port=80, https_port=443, bind_address=None,
                    expected_caddy_sha256=CADDY, wait_ready=None):
    """Run the pinned Caddy binary in challenge-only mode for pre-install site
    evidence, reusing persistent ACME account/certificate state across retries
    and always releasing both ports on exit or interruption."""
    binary = verify_pinned_caddy(caddy_path, expected_sha256=expected_caddy_sha256)
    state_dir = challenge_state_dir(host, hostname)
    data_dir = _ensure_private_dir(state_dir / "ingress-data")
    config_dir = _ensure_private_dir(state_dir / "caddy-config")
    pid_file = state_dir / "challenge.pid"
    caddyfile = state_dir / "Caddyfile"
    _reap_stale_challenge(pid_file)
    if http_port in (80, 443) or https_port in (80, 443):
        require(not first.listeners(), CONFLICT)
    rendered = render_challenge_caddyfile(
        hostname=hostname, http_value=http_value, https_value=https_value,
        data_directory=data_dir, acme_ca=acme_ca, acme_ca_root=acme_ca_root,
        http_port=http_port, https_port=https_port, bind_address=bind_address,
    )
    caddyfile.write_text(rendered, encoding="utf-8")
    caddyfile.chmod(0o600)
    env = {
        "HOME": str(state_dir),
        "PATH": "/usr/sbin:/usr/bin:/sbin:/bin",
        "LANG": "C.UTF-8",
        "XDG_DATA_HOME": str(data_dir),
        "XDG_CONFIG_HOME": str(config_dir),
    }
    proc = subprocess.Popen(
        [str(binary), "run", "--config", str(caddyfile), "--adapter", "caddyfile"],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        cwd=str(state_dir), env=env,
    )
    ticks = _proc_start_ticks(proc.pid)
    if ticks:
        pid_file.write_text(json.dumps({"pid": proc.pid, "startTicks": ticks}), encoding="utf-8")
        pid_file.chmod(0o600)
    try:
        if wait_ready is not None:
            wait_ready(proc, data_dir, caddyfile)
        else:
            time.sleep(0.2)
            require(proc.poll() is None, "challenge_caddy_failed")
        yield {"dataDirectory": data_dir, "caddyfile": caddyfile, "pid": proc.pid}
    finally:
        if proc.poll() is None:
            proc.send_signal(signal.SIGTERM)
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
        if proc.stderr is not None:
            proc.stderr.close()
        pid_file.unlink(missing_ok=True)
        caddyfile.unlink(missing_ok=True)
        if http_port in (80, 443) or https_port in (80, 443):
            deadline = time.monotonic() + 5.0
            while first.listeners() and time.monotonic() < deadline:
                time.sleep(0.05)
            require(not first.listeners(), CONFLICT)


def verify_site_evidence(service, request, signed):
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


def observe_with_challenge_caddy(host, service, state, *, caddy_path, login,
                                 prepare_dns=None, acme_ca=DEFAULT_ACME_CA, acme_ca_root=None,
                                 http_port=80, https_port=443, bind_address=None,
                                 expected_caddy_sha256=CADDY, wait_ready=None, max_logins=3,
                                 now=time.time):
    """Obtain site evidence using pinned challenge-only Caddy. Preserves the
    pending request nonce across login expiry on the unchanged site/controller
    so DNS does not need to be edited twice; cancels and rotates the nonce on
    controller, draft, installation, hostname, or sign-out changes."""
    direct_observe = getattr(host, "site_evidence", None)
    post = getattr(host, "site_evidence_post", None)
    if callable(direct_observe):
        observe = direct_observe
    elif callable(post):
        observe = lambda req: post(service["origin"], "/v1/site-evidence", req)
    else:
        raise Stop("site_evidence_unavailable")
    hostname = state["draft"]["hostname"]
    reset_next = False
    for _ in range(max_logins):
        request, saved_controller = pending_site_request(host, service, state, reset=reset_next)
        reset_next = False
        challenges = parse_site_challenges(login(json.loads(json.dumps(request))), request)
        if saved_controller is not None and challenges["controller"] != saved_controller:
            clear_pending_request(host, hostname)
            reset_next = True
            continue
        save_pending_request(host, service, state, request, challenges["controller"])
        if prepare_dns is not None:
            prepare_dns(challenges)
        with challenge_caddy(
            host, caddy_path=caddy_path, hostname=hostname,
            http_value=challenges["http"]["value"], https_value=challenges["https"]["value"],
            acme_ca=acme_ca, acme_ca_root=acme_ca_root,
            http_port=http_port, https_port=https_port, bind_address=bind_address,
            expected_caddy_sha256=expected_caddy_sha256, wait_ready=wait_ready,
        ):
            if now() >= challenges["expiresAt"]:
                continue
            signed = observe(json.loads(json.dumps(request)))
            if signed is None and now() >= challenges["expiresAt"]:
                continue
            account = verify_site_evidence(service, request, signed)
            clear_pending_request(host, hostname)
            return account, signed
    raise Stop("site_evidence_unavailable")


def digest(value):
    # profileDigest for the closed ASCII request and integer timestamps.
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).digest()


def controller(host, service, state, *, setup=None):
    login = getattr(host, "site_login", None)
    if callable(login):
        options = dict(getattr(host, "site_challenge_options", None) or {})
        caddy_path = options.pop("caddy_path", None)
        if caddy_path is None:
            require(setup is not None, "site_evidence_unavailable")
            caddy_path = setup.caddy()
        account, _ = observe_with_challenge_caddy(
            host, service, state, caddy_path=caddy_path, login=login, **options,
        )
        return account
    observe = getattr(host, "site_evidence", None)
    require(callable(observe), "site_evidence_unavailable")
    request = site_request(service, state)
    # The verifier must prove the connected account, name control, DNS and
    # public reachability for this exact request. Neither settings nor a wallet
    # address returned by the private page qualifies.
    signed = observe(json.loads(json.dumps(request)))
    return verify_site_evidence(service, request, signed)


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
            account = controller(host, service, state, setup=setup)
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
