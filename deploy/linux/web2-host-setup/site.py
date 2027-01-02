"""Host-side join for the private installer. No browser commands or paths.

The host driver independently verifies the installer UID, retained shipment
and pinned launcher. Only that driver may supply the observation transport
and request confirmation. A draft or an owner link grants no host authority.
"""
import base64
from contextlib import ExitStack, contextmanager
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import socket
import ssl
import stat
import subprocess
import tempfile
import time
import urllib.parse

from web2_host_setup_attended import ATTENDED
from web2_host_setup_base import require, sha256, Stop
from web2_host_setup_choices import MAX_HOSTNAME_LENGTH, closed, parse_choices, service_user
import web2_host_setup_first_run as first
from web2_host_setup_release import CADDY
from web2_host_setup_space import staged_file
from web2_host_setup_start import digest as record_digest, installer
from web2_host_setup_supervisor import holds_lock, registration

INVALID = "site_evidence_invalid"
CONFLICT = "pending_operation_conflict"
INTERFACE = (b'{"schema":"pirate.vps-service-interface/1","publishing":"pirate-managed-web2/1",'
             b'"recognition":"pirate.recognition-collector/1"}\n')
CURL = ("/usr/bin/curl", "-q", "-fsS", "--proto", "=https")
SITE_EVIDENCE_LIMIT = 65536
LOGIN_BODY_LIMIT = 40960
OPERATOR_SIGNING_MANIFEST_LIMIT = 65536
OPERATOR_SIGNING_HTML_LIMIT = 2 * 1024 * 1024
OPERATOR_SIGNING_CSP = (
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
    "connect-src 'self' https://*.megaeth.com; frame-src https://*.megaeth.com; "
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
)
OPERATOR_SIGNING_PURPOSES = (
    "community-activation", "connect", "enrollment", "installation-plan", "owner-authorization", "site-login"
)
OPERATOR_SIGNING_CONTENT_TYPES = {
    "text/html", "text/javascript", "text/css", "image/png", "image/svg+xml", "font/woff2"
}
DEFAULT_ACME_CA = "https://acme-v02.api.letsencrypt.org/directory"
CHALLENGE_PATH = "/.well-known/pirate-site-challenge"
HEX64 = re.compile(r"[0-9a-f]{64}")
HEX64_0X = re.compile(r"0x(?!0{64})[0-9a-f]{64}")
HOSTNAME = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+")


def compact_json(value):
    return json.dumps(value, separators=(",", ":"), allow_nan=False).encode("utf-8")


def _curl_get_https(url, *, limit, timeout=10):
    require(isinstance(url, str) and url.startswith("https://") and len(url) <= 2048, "operator_signing_origin_invalid")
    with subprocess.Popen([*CURL, "--max-time", str(timeout), "--max-redirs", "0",
                           "-H", "Cache-Control: no-store",
                           "--write-out", "%{http_code}", url],
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env={}) as proc:
        data = proc.stdout.read(limit + 4)
        if len(data) > limit + 3:
            proc.kill()
            proc.wait()
            raise Stop("operator_signing_asset_limit")
        if proc.wait() != 0 or not data.endswith(b"200"):
            raise Stop("operator_signing_manifest_unavailable")
        return data[:-3]


def verify_signing_helper_preflight(signing_origin, expected_closure_sha256, *,
                                    opener_origin=f"http://localhost:{first.PORT}",
                                    required_purposes=("site-login",),
                                    fetch_bytes=None):
    """Read-only preflight mirroring operator-signing-preflight.ts before
    publishing signingOrigin to first_run.py. Verifies manifest schema,
    pinned closureSha256, required site-login purpose, and served HTML digest."""
    require(isinstance(signing_origin, str) and first.SIGNING_ORIGIN_RE.fullmatch(signing_origin),
            "operator_signing_origin_invalid")
    require(isinstance(expected_closure_sha256, str) and HEX64_0X.fullmatch(expected_closure_sha256),
            "operator_signing_closure_pin_invalid")
    reader = fetch_bytes if callable(fetch_bytes) else _curl_get_https
    manifest_raw = reader(signing_origin + "/operator-signing/manifest.json", limit=OPERATOR_SIGNING_MANIFEST_LIMIT)
    require(isinstance(manifest_raw, (bytes, bytearray)) and len(manifest_raw) <= OPERATOR_SIGNING_MANIFEST_LIMIT,
            "operator_signing_manifest_invalid")
    try:
        manifest = json.loads(bytes(manifest_raw).decode("utf-8"), object_pairs_hook=first.unique)
        closed(manifest, ("schema", "origin", "closureSha256", "supportedPurposes", "files"))
    except (ValueError, UnicodeDecodeError, Stop, RecursionError):
        raise Stop("operator_signing_manifest_invalid") from None
    require(manifest["schema"] == "pirate.operator-signing-manifest/1"
            and manifest["origin"] == signing_origin
            and isinstance(manifest["closureSha256"], str)
            and HEX64_0X.fullmatch(manifest["closureSha256"]),
            "operator_signing_manifest_invalid")
    purposes = manifest["supportedPurposes"]
    require(isinstance(purposes, list) and 0 < len(purposes) <= len(OPERATOR_SIGNING_PURPOSES)
            and all(isinstance(p, str) and p in OPERATOR_SIGNING_PURPOSES for p in purposes)
            and len(set(purposes)) == len(purposes) and purposes == sorted(purposes),
            "operator_signing_purposes_invalid")
    require(all(p in purposes for p in required_purposes), "operator_signing_purpose_unsupported")
    files = manifest["files"]
    require(isinstance(files, list) and 0 < len(files) <= 64, "operator_signing_manifest_invalid")
    seen_paths = set()
    html_entry = None
    for row in files:
        closed(row, ("path", "sha256", "contentType"))
        p, d, ct = row["path"], row["sha256"], row["contentType"]
        require(isinstance(p, str) and (p == "/operator-signing" or re.fullmatch(r"/assets/[A-Za-z0-9_-]+\.[A-Za-z0-9]+", p))
                and isinstance(d, str) and HEX64_0X.fullmatch(d)
                and isinstance(ct, str) and ct in OPERATOR_SIGNING_CONTENT_TYPES
                and ((p == "/operator-signing") == (ct == "text/html"))
                and p not in seen_paths,
                "operator_signing_manifest_invalid")
        seen_paths.add(p)
        if p == "/operator-signing":
            html_entry = row
    require(html_entry is not None, "operator_signing_manifest_invalid")
    closure = {
        "schema": "pirate.operator-signing-closure/1",
        "origin": manifest["origin"],
        "contentSecurityPolicy": OPERATOR_SIGNING_CSP,
        "supportedPurposes": purposes,
        "files": files,
    }
    recomputed = "0x" + digest(closure).hex()
    require(recomputed == manifest["closureSha256"] == expected_closure_sha256,
            "operator_signing_closure_mismatch")
    html_url = f"{signing_origin}/operator-signing?openerOrigin={urllib.parse.quote(opener_origin, safe='')}"
    html_raw = reader(html_url, limit=OPERATOR_SIGNING_HTML_LIMIT)
    require(isinstance(html_raw, (bytes, bytearray)) and len(html_raw) <= OPERATOR_SIGNING_HTML_LIMIT,
            "operator_signing_html_unavailable")
    html_sha = "0x" + hashlib.sha256(bytes(html_raw)).hexdigest()
    require(html_sha == html_entry["sha256"], "operator_signing_html_digest_mismatch")
    return {"origin": signing_origin, "closureSha256": recomputed, "supportedPurposes": purposes, "htmlSha256": html_sha}


def post_json(origin, path, payload, *, limit=SITE_EVIDENCE_LIMIT, timeout=30):
    """Exact no-redirect compact-JSON HTTPS POST for site-evidence routes."""
    require(isinstance(origin, str) and re.fullmatch(r"https://[A-Za-z0-9.-]+(:[0-9]+)?", origin)
            and path in ("/v1/site-evidence", "/v1/site-evidence/login", "/v1/site-evidence/logout"), INVALID)
    body = compact_json(payload)
    body_limit = LOGIN_BODY_LIMIT if path in ("/v1/site-evidence/login", "/v1/site-evidence/logout") else 16384
    require(len(body) <= body_limit, INVALID)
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
    require(isinstance(hostname, str) and len(hostname) <= MAX_HOSTNAME_LENGTH and HOSTNAME.fullmatch(hostname)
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


def _ensure_public_dir(path):
    path.mkdir(mode=0o755, parents=True, exist_ok=True)
    info = path.lstat()
    require(path.resolve() == path and stat.S_ISDIR(info.st_mode)
            and info.st_uid == os.geteuid() and not info.st_mode & 0o022, "directory_unsafe")
    return path


def challenge_public_dir(host, hostname):
    site = hostname.replace(".", "-")
    base = _ensure_public_dir(Path(host.library) / "site-challenge")
    return _ensure_public_dir(base / site)


def challenge_state_dir(host, hostname):
    return _ensure_private_dir(challenge_public_dir(host, hostname) / "private")


def challenge_view_path(host, hostname):
    return challenge_public_dir(host, hostname) / "public-challenge.json"


def publish_challenge_view(host, hostname, view):
    path = challenge_view_path(host, hostname)
    fd, temp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            json.dump(view, out, separators=(",", ":"), allow_nan=False)
            out.flush()
            os.fchmod(fd, 0o644)
            os.fsync(fd)
        os.replace(temp, path)
    finally:
        Path(temp).unlink(missing_ok=True)


def clear_challenge_view(host, hostname):
    challenge_view_path(host, hostname).unlink(missing_ok=True)


def read_user_login(home, uid):
    path = Path(home) / "login.json"
    try:
        row = first.read(path, uid, limit=first.LOGIN_LIMIT)
        return first.validate_login(row)
    except (OSError, Stop, ValueError, KeyError, TypeError):
        return None


def read_user_logout(home, uid):
    path = Path(home) / "logout.json"
    try:
        row = first.read(path, uid, limit=first.LOGIN_LIMIT)
        return first.validate_logout(row)
    except (OSError, Stop, ValueError, KeyError, TypeError):
        return None


def pending_request_path(host, hostname):
    return challenge_state_dir(host, hostname) / "pending-request.json"


def clear_pending_request(host, hostname):
    pending_request_path(host, hostname).unlink(missing_ok=True)
    clear_challenge_view(host, hostname)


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
            if (set(saved) <= {"stateDigest", "request", "controller", "dns", "challenges", "loginAccepted"}
                    and {"stateDigest", "request", "controller"} <= set(saved)):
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
    _write_pending_request(path, {"stateDigest": state_digest, "request": fresh_request, "controller": None, "dns": None})
    return json.loads(json.dumps(fresh_request)), None


def pending_dns(host, hostname):
    path = pending_request_path(host, hostname)
    try:
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
            info = os.fstat(stream.fileno())
            if not (stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.geteuid()
                    and not info.st_mode & 0o077 and info.st_size <= 8192):
                return None
            saved = json.loads(stream.read(8193), object_pairs_hook=first.unique)
            return saved.get("dns")
    except (OSError, ValueError, Stop, TypeError):
        return None


def _login_accepted_record(user_login):
    return {
        "requestSha256": user_login["requestSha256"],
        "controller": user_login["controller"],
        "issuedAt": user_login["issuedAt"],
        "signatureSha256": hashlib.sha256(user_login["signature"].encode("ascii")).hexdigest(),
    }


def pending_accepted_challenges(host, hostname, user_login, request):
    path = pending_request_path(host, hostname)
    try:
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
            info = os.fstat(stream.fileno())
            if not (stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.geteuid()
                    and not info.st_mode & 0o077 and info.st_size <= 8192):
                return None
            saved = json.loads(stream.read(8193), object_pairs_hook=first.unique)
            if saved.get("loginAccepted") != _login_accepted_record(user_login):
                return None
            raw = saved.get("challenges")
            if raw is None:
                return None
            return parse_site_challenges(raw, request)
    except (OSError, ValueError, Stop, TypeError, KeyError):
        return None


def save_pending_request(host, service, state, request, controller_address, *, dns=None, challenges=None, login_accepted=None):
    path = pending_request_path(host, state["draft"]["hostname"])
    state_digest = digest([service["origin"], state]).hex()
    row = {
        "stateDigest": state_digest,
        "request": json.loads(json.dumps(request)),
        "controller": controller_address,
        "dns": dns,
    }
    if challenges is not None and login_accepted is not None:
        row["challenges"] = challenges
        row["loginAccepted"] = login_accepted
    _write_pending_request(path, row)


def sign_out_site_evidence(host, service, state, logout_payload):
    """Revoke active login at the issuer and cancel the pending host request
    so a subsequent attempt must generate a fresh nonce and challenge."""
    post = getattr(host, "site_evidence_post", None)
    require(callable(post), "site_evidence_unavailable")
    try:
        return post(service["origin"], "/v1/site-evidence/logout", logout_payload)
    finally:
        clear_pending_request(host, state["draft"]["hostname"])


def _check_challenge_endpoint(*, scheme, hostname, connect_host, port, expected_value, ca_file=None, timeout=5.0):
    """Verify live HTTP or TLS 1.3 HTTPS challenge response with strict CA trust."""
    conn = None
    try:
        if scheme == "https":
            ctx = ssl.create_default_context(cafile=str(ca_file) if ca_file else None)
            ctx.minimum_version = ssl.TLSVersion.TLSv1_3
            ctx.check_hostname = True
            ctx.verify_mode = ssl.CERT_REQUIRED
            raw = socket.create_connection((connect_host, port), timeout=timeout)
            try:
                sock = ctx.wrap_socket(raw, server_hostname=hostname)
            except Exception:
                raw.close()
                return False
            conn = http.client.HTTPSConnection(hostname, port, timeout=timeout, context=ctx)
            conn.sock = sock
        else:
            conn = http.client.HTTPConnection(connect_host, port, timeout=timeout)
        conn.request("GET", CHALLENGE_PATH, headers={"Host": hostname, "Cache-Control": "no-cache"})
        resp = conn.getresponse()
        body = resp.read(256)
        cc = (resp.getheader("Cache-Control") or "").lower()
        return resp.status == 200 and "no-store" in cc and body.decode("utf-8", errors="strict") == expected_value
    except (OSError, http.client.HTTPException, ssl.SSLError, UnicodeDecodeError):
        return False
    finally:
        if conn is not None:
            try:
                conn.close()
            except OSError:
                pass


def wait_for_challenge_ready(proc, *, hostname, http_port, https_port, http_value, https_value,
                             bind_address=None, ca_file=None, timeout=60.0, poll_interval=0.25,
                             deadline_epoch=None, now=time.time):
    """Wait until challenge-only Caddy serves BOTH the expected HTTP and trusted
    TLS 1.3 HTTPS challenge bodies, or until timeout / login expiry."""
    connect_host = bind_address or "127.0.0.1"
    wait_until = time.monotonic() + timeout
    while True:
        require(proc.poll() is None, "challenge_caddy_failed")
        http_ok = _check_challenge_endpoint(
            scheme="http", hostname=hostname, connect_host=connect_host,
            port=http_port, expected_value=http_value,
        )
        https_ok = http_ok and _check_challenge_endpoint(
            scheme="https", hostname=hostname, connect_host=connect_host,
            port=https_port, expected_value=https_value, ca_file=ca_file,
        )
        if http_ok and https_ok:
            return True
        if deadline_epoch is not None and now() >= deadline_epoch:
            return False
        if time.monotonic() >= wait_until:
            return False
        time.sleep(min(poll_interval, max(0.01, wait_until - time.monotonic())))


def stage_protected_shipment(host, directory, uid, pin, url, expected_program):
    """Verify an unprivileged user's shipment inbox against the pinned release
    and copy it into a root-owned 0700 directory under host.library/shipments."""
    source = Path(directory)
    folder = source.lstat()
    require(source.resolve() == source and stat.S_ISDIR(folder.st_mode)
            and folder.st_uid in (os.geteuid(), uid) and not folder.st_mode & 0o022, "directory_unsafe")
    body, index, files = first.release(source, pin, url)
    require(all(row.st_uid in (os.geteuid(), uid) and not row.st_mode & 0o022 for row in files.values()),
            "shipment_file_unsafe")
    require(body["files"].get("service-interface.json") == hashlib.sha256(INTERFACE).hexdigest(),
            "shared_interface_mismatch")
    require(all(body["files"].get(name) == expected for name, expected in expected_program.items()),
            "setup_program_not_from_this_release")
    require(set(files) == {"shipment.json", *index["files"]}, "shipment_conflict")
    if folder.st_uid == os.geteuid() and all(row.st_uid == os.geteuid() for row in files.values()):
        for name, row in index["files"].items():
            staged_file(source, files, name, row["sha256"], row["size"])
        return source
    base = _ensure_private_dir(Path(host.library) / "shipments")
    dest = base / pin
    if os.path.lexists(dest):
        dinfo = dest.lstat()
        require(dest.resolve() == dest and stat.S_ISDIR(dinfo.st_mode)
                and dinfo.st_uid == os.geteuid() and not dinfo.st_mode & 0o077, "directory_unsafe")
        dbody, dindex, dfiles = first.release(dest, pin, url)
        require(set(dfiles) == {"shipment.json", *dindex["files"]}
                and all(row.st_uid == os.geteuid() and not row.st_mode & 0o077 for row in dfiles.values()),
                "shipment_file_unsafe")
        for name, row in dindex["files"].items():
            staged_file(dest, dfiles, name, row["sha256"], row["size"])
        return dest
    staging = Path(tempfile.mkdtemp(prefix=f".stage-{pin[:12]}-", dir=base))
    try:
        staging.chmod(0o700)
        to_copy = {"shipment.json": (pin, None), **{name: (row["sha256"], row["size"]) for name, row in index["files"].items()}}
        for name, (expected_sha, expected_size) in to_copy.items():
            src_info = files[name]
            require(stat.S_ISREG(src_info.st_mode) and src_info.st_nlink == 1, "shipment_file_unsafe")
            src_fd = os.open(source / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            digest_hash = hashlib.sha256()
            copied_size = 0
            try:
                require(os.path.samestat(os.fstat(src_fd), src_info), "shipment_file_unsafe")
                dst_fd = os.open(staging / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
                with os.fdopen(src_fd, "rb") as src_stream, os.fdopen(dst_fd, "wb") as out:
                    src_fd = -1
                    while chunk := src_stream.read(1024 * 1024):
                        digest_hash.update(chunk)
                        copied_size += len(chunk)
                        out.write(chunk)
                    out.flush()
                    os.fsync(out.fileno())
            finally:
                if src_fd >= 0:
                    os.close(src_fd)
            require(digest_hash.hexdigest() == expected_sha
                    and (expected_size is None or copied_size == expected_size), "shipment_conflict")
        with first.closing_directory(staging) as sfd:
            os.fsync(sfd)
        try:
            os.rename(staging, dest)
        except OSError:
            shutil.rmtree(staging, ignore_errors=True)
            return stage_protected_shipment(host, dest, os.geteuid(), pin, url, expected_program)
        with first.closing_directory(base) as bfd:
            os.fsync(bfd)
        return dest
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise


@contextmanager
def challenge_caddy(host, *, caddy_path, hostname, http_value, https_value,
                    acme_ca=DEFAULT_ACME_CA, acme_ca_root=None,
                    http_port=80, https_port=443, bind_address=None,
                    expected_caddy_sha256=CADDY, wait_ready=None,
                    ready_timeout=60.0, poll_interval=0.25,
                    deadline_epoch=None, now=time.time):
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
            ready = wait_ready(proc, data_dir, caddyfile)
            ready = True if ready is None else bool(ready)
        else:
            ready = wait_for_challenge_ready(
                proc, hostname=hostname, http_port=http_port, https_port=https_port,
                http_value=http_value, https_value=https_value,
                bind_address=bind_address, ca_file=acme_ca_root,
                timeout=ready_timeout, poll_interval=poll_interval,
                deadline_epoch=deadline_epoch, now=now,
            )
        yield {"dataDirectory": data_dir, "caddyfile": caddyfile, "pid": proc.pid, "ready": ready}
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


def verify_site_evidence(service, request, signed, *, now=time.time):
    require(signed is not None, "site_evidence_unavailable")
    try:
        trust = service["trust"]
        closed(signed, ("schema", "keyId", "body", "signature"))
        body = closed(signed["body"], ("schema", "request", "issuedAt", "expiresAt", "controller",
                                      "nameControlled", "reachable"))
        issued, expires = body["issuedAt"], body["expiresAt"]
        current = now()
        require(signed["schema"] == "pirate.local-signed-record/1" and signed["keyId"] == trust["keyId"]
                and body["schema"] == "pirate.web2-site-evidence/1" and digest(body["request"]) == digest(request)
                and body["nameControlled"] is True and body["reachable"] is True
                and type(issued) is int and type(expires) is int and issued <= current < expires <= issued + 300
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
        require(result.returncode == 0 and now() < expires, INVALID)
        return body["controller"]
    except (Stop, KeyError, ValueError, TypeError, RecursionError):
        raise Stop(INVALID) from None


def observe_with_challenge_caddy(host, service, state, *, caddy_path, login,
                                 prepare_dns=None, logout=None, acme_ca=DEFAULT_ACME_CA, acme_ca_root=None,
                                 http_port=80, https_port=443, bind_address=None,
                                 expected_caddy_sha256=CADDY, wait_ready=None, max_logins=3,
                                 ready_timeout=60.0, poll_interval=0.25,
                                 evidence_attempts=3, evidence_retry_interval=1.0,
                                 now=time.time):
    """Obtain site evidence using pinned challenge-only Caddy. Preserves the
    pending request nonce across login expiry and through proposal/confirmation
    on the unchanged site/controller so DNS does not need to be edited twice;
    cancels and rotates the nonce on controller, draft, installation, hostname,
    or sign-out changes. Caller clears pending request only after choices are
    durably persisted."""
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
            if callable(logout):
                logout(json.loads(json.dumps(request)), challenges["controller"])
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
            ready_timeout=ready_timeout, poll_interval=poll_interval,
            deadline_epoch=challenges["expiresAt"], now=now,
        ) as running:
            if not running["ready"] or now() >= challenges["expiresAt"]:
                continue
            signed = None
            for attempt in range(max(1, evidence_attempts)):
                if now() >= challenges["expiresAt"]:
                    break
                signed = observe(json.loads(json.dumps(request)))
                if signed is not None:
                    break
                if attempt + 1 < evidence_attempts and now() < challenges["expiresAt"]:
                    time.sleep(evidence_retry_interval)
            if signed is None and now() >= challenges["expiresAt"]:
                continue
            account = verify_site_evidence(service, request, signed, now=now)
            return account, signed
    raise Stop("site_evidence_unavailable")


def digest(value):
    # profileDigest for the closed ASCII request and integer timestamps.
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).digest()


def observe_from_private_setup(host, service, state, *, setup, home, uid, locked_controller=None):
    """Production host driver path using Host.site_evidence_post, untrusted
    login.json/logout.json from the paired private page, owner-visible DNS
    projection in public-challenge.json, and pinned challenge-only Caddy."""
    post = getattr(host, "site_evidence_post", None)
    require(callable(post), "site_evidence_unavailable")
    options = dict(getattr(host, "site_challenge_options", None) or {})
    now = options.pop("now", time.time)
    caddy_path = options.pop("caddy_path", None)
    evidence_attempts = options.pop("evidence_attempts", 3)
    evidence_retry_interval = options.pop("evidence_retry_interval", 1.0)
    hostname = state["draft"]["hostname"]
    server_ipv4 = state["draft"]["serverIpv4"]

    signing_origin = service.get("signingOrigin")
    signing_closure = service.get("signingClosureSha256")
    if signing_origin is not None or signing_closure is not None:
        preflight = getattr(host, "signing_preflight", None)
        if callable(preflight):
            preflight(signing_origin, signing_closure)
        else:
            verify_signing_helper_preflight(signing_origin, signing_closure)
    signing_fields = {"signingOrigin": signing_origin} if signing_origin is not None else {}

    logout = read_user_logout(home, uid)
    if logout is not None:
        if locked_controller is None:
            post(service["origin"], "/v1/site-evidence/logout",
                 {"schema": "pirate.web2-site-logout/1", **logout})
            clear_pending_request(host, hostname)
            (Path(home) / "login.json").unlink(missing_ok=True)
        (Path(home) / "logout.json").unlink(missing_ok=True)

    request, saved_controller = pending_site_request(host, service, state)
    if locked_controller is not None:
        saved_controller = saved_controller or locked_controller
    req_sha = digest(request).hex()
    prior_dns = pending_dns(host, hostname)
    user_login = read_user_login(home, uid)
    if user_login is not None and saved_controller is not None and user_login["controller"] != saved_controller:
        (Path(home) / "login.json").unlink(missing_ok=True)
        user_login = None
        if locked_controller is None:
            clear_pending_request(host, hostname)
            request, saved_controller = pending_site_request(host, service, state, reset=True)
            req_sha = digest(request).hex()
            prior_dns = None

    expired = user_login is not None and user_login["requestSha256"] == req_sha and now() >= user_login["expiresAt"]
    if user_login is None or user_login["requestSha256"] != req_sha or expired:
        view = {
            "schema": "pirate.web2-site-challenge-view/1",
            "status": "login_expired" if expired else "awaiting_login",
            "requestSha256": req_sha,
            "request": request,
            "expired": bool(expired),
            **({"controller": saved_controller} if saved_controller else {}),
            **({"dns": prior_dns} if prior_dns else {}),
            **signing_fields,
        }
        publish_challenge_view(host, hostname, view)
        raise Stop("awaiting_site_login", 3, requestSha256=req_sha, expired=bool(expired),
                   **({"dns": prior_dns} if prior_dns else {}),
                   prompt="Sign in with your MOSS controller account on the private setup page, then run this command again.")

    cached_challenges = pending_accepted_challenges(host, hostname, user_login, request)
    if cached_challenges is not None and now() < cached_challenges["expiresAt"]:
        challenges = cached_challenges
    else:
        login_payload = {
            "schema": "pirate.web2-site-login/1",
            "request": request,
            "controller": user_login["controller"],
            "issuedAt": user_login["issuedAt"],
            "expiresAt": user_login["expiresAt"],
            "signature": user_login["signature"],
        }
        raw_challenges = post(service["origin"], "/v1/site-evidence/login", login_payload)
        if raw_challenges is None and saved_controller is not None and prior_dns is not None:
            publish_challenge_view(host, hostname, {
                "schema": "pirate.web2-site-challenge-view/1",
                "status": "login_expired",
                "requestSha256": req_sha,
                "request": request,
                "controller": saved_controller,
                "expired": True,
                "dns": prior_dns,
                **signing_fields,
            })
            raise Stop("awaiting_site_login", 3, requestSha256=req_sha, expired=True, dns=prior_dns,
                       prompt="Sign in again on the private setup page with your MOSS controller account without changing your DNS record.")
        require(raw_challenges is not None, "site_evidence_unavailable")
        challenges = parse_site_challenges(raw_challenges, request)
    dns_info = {**challenges["dns"], "ipv4": server_ipv4}
    save_pending_request(
        host, service, state, request, challenges["controller"],
        dns=dns_info, challenges=challenges, login_accepted=_login_accepted_record(user_login),
    )
    publish_challenge_view(host, hostname, {
        "schema": "pirate.web2-site-challenge-view/1",
        "status": "awaiting_dns",
        "requestSha256": req_sha,
        "request": request,
        "controller": challenges["controller"],
        "expiresAt": challenges["expiresAt"],
        "expired": False,
        "dns": dns_info,
        **signing_fields,
    })

    if caddy_path is None:
        require(setup is not None, "site_evidence_unavailable")
        caddy_path = setup.caddy(work_parent=challenge_state_dir(host, hostname))
    with challenge_caddy(
        host, caddy_path=caddy_path, hostname=hostname,
        http_value=challenges["http"]["value"], https_value=challenges["https"]["value"],
        deadline_epoch=challenges["expiresAt"], now=now, **options,
    ) as running:
        if not running["ready"] or now() >= challenges["expiresAt"]:
            if now() >= challenges["expiresAt"]:
                publish_challenge_view(host, hostname, {
                    "schema": "pirate.web2-site-challenge-view/1",
                    "status": "login_expired",
                    "requestSha256": req_sha,
                    "request": request,
                    "controller": challenges["controller"],
                    "expired": True,
                    "dns": dns_info,
                    **signing_fields,
                })
                raise Stop("awaiting_site_login", 3, requestSha256=req_sha, expired=True, dns=dns_info,
                           prompt="Your MOSS login expired while DNS or HTTPS was updating. Sign in again on the private setup page without changing your DNS record.")
            raise Stop("awaiting_site_verification", 3, requestSha256=req_sha, dns=dns_info,
                       expiresAt=challenges["expiresAt"],
                       prompt="Waiting for DNS and HTTPS challenge responses on this server. Check your DNS A and TXT records, then run this command again.")
        signed = None
        for attempt in range(max(1, evidence_attempts)):
            if now() >= challenges["expiresAt"]:
                break
            signed = post(service["origin"], "/v1/site-evidence", request)
            if signed is not None:
                break
            if attempt + 1 < evidence_attempts and now() < challenges["expiresAt"]:
                time.sleep(evidence_retry_interval)
        if signed is None:
            if now() >= challenges["expiresAt"]:
                publish_challenge_view(host, hostname, {
                    "schema": "pirate.web2-site-challenge-view/1",
                    "status": "login_expired",
                    "requestSha256": req_sha,
                    "request": request,
                    "controller": challenges["controller"],
                    "expired": True,
                    "dns": dns_info,
                    **signing_fields,
                })
                raise Stop("awaiting_site_login", 3, requestSha256=req_sha, expired=True, dns=dns_info,
                           prompt="Your MOSS login expired while DNS or HTTPS was updating. Sign in again on the private setup page without changing your DNS record.")
            raise Stop("awaiting_site_verification", 3, requestSha256=req_sha, dns=dns_info,
                       expiresAt=challenges["expiresAt"],
                       prompt="Publish the DNS A and TXT records shown on the private setup page, then run this command again.")
        account = verify_site_evidence(service, request, signed, now=now)
        return account


def controller(host, service, state, *, setup=None, home=None, uid=None, locked_controller=None):
    observe = getattr(host, "site_evidence", None)
    if callable(observe):
        request = site_request(service, state)
        # The verifier must prove the connected account, name control, DNS and
        # public reachability for this exact request. Neither settings nor a wallet
        # address returned by the private page qualifies.
        signed = observe(json.loads(json.dumps(request)))
        return verify_site_evidence(service, request, signed)
    login = getattr(host, "site_login", None)
    if callable(login):
        options = dict(getattr(host, "site_challenge_options", None) or {})
        caddy_path = options.pop("caddy_path", None)
        if caddy_path is None:
            require(setup is not None, "site_evidence_unavailable")
            caddy_path = setup.caddy(work_parent=challenge_state_dir(host, state["draft"]["hostname"]))
        account, _ = observe_with_challenge_caddy(
            host, service, state, caddy_path=caddy_path, login=login, **options,
        )
        return account
    require(home is not None and uid is not None, "site_evidence_unavailable")
    return observe_from_private_setup(
        host, service, state, setup=setup, home=home, uid=uid, locked_controller=locked_controller,
    )


def refresh_site_evidence(setup, service):
    """Refresh site evidence before signing when slow setup steps (e.g. image
    import) outlast the 60-second DNS-TTL-bounded site proof. Keeps the exact
    same pending request nonce and DNS TXT value and enforces the already
    consented controller address."""
    ctx = getattr(setup, "site_context", None)
    require(ctx is not None and "signed" not in setup.done, "shared_evidence_expired")
    expected_controller = setup.fixed["shared"]["controller"]
    account = controller(
        setup.h, service, ctx["state"], setup=setup, home=ctx["home"], uid=ctx["uid"],
        locked_controller=expected_controller,
    )
    require(account == expected_controller, "site_controller_changed")
    return account


def watcher_view(setup, *, joining=False):
    """Under the site lock, bind the public projection to the private registration."""
    host, root = setup.h, setup.root
    path = host.setup / "watcher.json"
    stamp = first.watcher_stamp(path)
    record = closed(registration(path), ("schema", "choices", "review", "saved", "journal"))
    review = host.verified(setup)
    pin = host.setup_manager.registered()
    require(holds_lock(root / "lock") and set(host.setup.iterdir()) == {root, path}
            and record["schema"] == "pirate.setup-watcher/1" and record["choices"] == setup.fixed
            and record["review"] == review and review["installationId"] == setup.id
            and review["origin"] == "https://" + setup.c["hostname"]
            and installer(review["installer"]) == setup.installer
            and review["signedReviewSha256"] == record_digest(record["saved"])
            and (pin == record_digest(record) or joining and pin is None)
            and first.watcher_stamp(path) == stamp, CONFLICT)
    view = first.read(root / "private-setup.json", first.ROOT_UID)
    if "watcher" in view:
        require(view.pop("watcher") == stamp, CONFLICT)
        if view["stage"] == "wizard":
            view.pop("session")
            view["stage"] = "pending"
    draft = dict(hostname=setup.c["hostname"], serverIpv4=setup.c["serverIpv4"],
                 features=setup.c["features"], comments=setup.c["shared"]["discussion"])
    require(view == dict(setup.installer, service=view["service"], draft=draft, unit=ATTENDED, stage="pending")
            and view["service"].endswith("/install/v1/" + review["releaseSourceHead"]), CONFLICT)
    return view, stamp


def publish_status(setup, ready, *, registering=False):
    """Both the initial host driver and the reboot watcher hold the site lock."""
    path = setup.root / "private-setup.json"
    if registering:
        require(holds_lock(setup.h.setup) and not ready, "setup_lock_required")
    view, stamp = watcher_view(setup, joining=registering)
    view["watcher"] = stamp
    if ready:
        import web2_host_setup_machine as machine
        current = machine.snapshot(setup)
        sockets = current["sockets"]
        front = [(address, inode) for port, address, inode, _ in sockets if port == 8789]
        require(current["attended"] == "active" and current["web"] == "inactive" and not current["job"]
                and current["unit"] == ATTENDED and len(front) == 1 and front[0][0] == "127.0.0.1",
                "attended_service_stopped")
        view.update(stage="wizard", session=dict(boot=setup.h.boot_id(), front=front[0][1],
                    public=sorted([port, inode] for port, _, inode, _ in sockets if port in (80, 443))))
    setup.write(path, json.dumps(view), 0o644)
    setup.sync_steps()


def bind(Setup, service, host, home, uid, identity, directory, pin, url, *, confirmation=None, resume=False):
    """Propose, bind or reconstruct. Return a Setup for the trusted driver.
    No signing, service startup, privilege change or network implementation."""
    require(service and service.get("origin") and service.get("trust"), "shared_service_unavailable")
    class PrivateSetup(Setup):
        @contextmanager
        def site_lock(self):
            with super().site_lock(), ExitStack() as self.turnover:
                yield

        def clear(self):
            with first.yield_front(self):
                return super().clear()

        def record_review(self, start):
            super().record_review(start)
            # Signing is durable. Exclude a concurrent launcher until the
            # watcher owns reconnect, or release the lock on interruption.
            if not os.path.lexists(self.h.setup / "watcher.json"):
                self.turnover.enter_context(first.yield_front(self, retire=True))

        def attend(self):
            self.turnover.close()
            return super().attend()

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
        setup = PrivateSetup(host, draft)
        require(all(body["files"].get(name) == expected for name, expected in setup.program().items()),
                "setup_program_not_from_this_release")
        root = setup.root
        journal = root / "steps.json"
        if resume:
            require(root.is_dir() and root.resolve() == root and journal.exists(), CONFLICT)
        else:
            require(not first.listeners() and not os.path.lexists(journal), CONFLICT)
            account = controller(host, service, state, setup=setup, home=home, uid=uid)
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
                # Keep pending-request.json until signing completes so slow setup
                # steps (image import, resume) can refresh 60s site evidence without
                # forcing a second DNS edit; store the bound refresh context.
                setup.site_context = {"home": Path(home), "uid": uid, "state": state, "service": service}
                # The journal is authoritative. A lost reply or interrupted
                # publication recovers this view without another approval.
                view = root / "private-setup.json"
                pending = dict(state, unit=ATTENDED, stage="pending")
                if os.path.lexists(view):
                    if os.path.lexists(host.setup / "watcher.json"):
                        existing, _ = watcher_view(setup, joining=True)
                    else:
                        existing = first.read(view, first.ROOT_UID)
                    require(existing == pending, CONFLICT)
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
