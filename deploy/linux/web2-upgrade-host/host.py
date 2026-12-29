"""What the switch does to the server."""
import errno
import hashlib
import http.client
import json
import os
from pathlib import Path
import pwd
import re
import shlex
import socket
import ssl
import stat
import subprocess
import time
from urllib.parse import urlsplit

from base import (
    DOCKER, HEX, KEPT_SOCKETS, KEYS, LOCK, PYTHON, RECORDS, RUN, RUNTIME, SETUP, SOCKETS, SPACE_MARGIN, SYSTEM, WANTS, Stop, canonical_digest, discard_mounts, plain_path, require,
    require_space, same, say, sha256, sync_dir, write,
)
from machine import Machine
from names import hns_name

GIB = 1024 ** 3
UPDATE_WAIT = {False: 1800, True: 300}  # Seconds for an update of the server, less if the site is down.
SITE_WAIT = 300  # Seconds until a started site must answer.
DOWN_WAIT = 60  # Seconds without any answer until a site counts as down.
STOP_WAIT = 310  # Seconds until a stopping unit must settle, past terminate's TimeoutStopSec=300.
SHOW_WAIT = 15  # Seconds for one systemd state query; settled_active caps it by what is left of STOP_WAIT.
PAGE = "web2-upgrade-approval-cli.ts"  # The release's own page, and the only way in for the owner.
WRITER_FILES = ("bee-proxy.mjs", "viewer-pieces.mjs", "install-writer.py", "one_server.py", "writer_binding.py")
WRITER_LIB, WRITER_ETC, WRITER_STATE = Path("/opt/pirate-writer"), Path("/etc/pirate-writer"), Path("/var/lib/pirate-writer-setup")
WRITER_UNIT, WRITER_PORT = "pirate-writer-proxy.service", 17633
# In order. All of them rest on the installed site, and from `candidate` on they rest on one attempt.
AFTER_COPY = ("facts", "bind", "measure", "window", "candidate", "first", "owner", "issue", "second", "operation", "agent", "web", "plan")
# One record for everything that can open the Live exception or describe the stopped site.
# Written in one atomic save and cleared in one atomic save.
LIVE_EXCEPTION_FIELDS = ("priorLiveDown", "giveUpLive", "giveUpLiveNonce")
OUTAGE_FIELDS = ("priorDown", *LIVE_EXCEPTION_FIELDS)
STOP_RECORD_FIELDS = ("priorActive", "priorAgentActive", "priorEnabled", "priorContainerRunning", "stoppedWhileDown", *OUTAGE_FIELDS)


def has_live_exception(h):
    """Whether a saved Live-exception record exists in h.done."""
    return any(h.done.get(key) for key in LIVE_EXCEPTION_FIELDS)


def write_stop_record(h, updates=None, remove=()):
    """Persist or clear the stop / Live-exception record in one atomic save."""
    if hasattr(h, "write_stop_record"):
        return h.write_stop_record(updates, remove=remove)
    updates = dict(updates or {})
    remove = tuple(k for k in remove if k not in updates)
    if not any(k in h.done for k in remove) and not any(k not in h.done or h.done[k] != v for k, v in updates.items()):
        return False
    before = dict(h.done)
    for k in remove:
        h.done.pop(k, None)
    try:
        if updates:
            items = list(updates.items())
            for k, v in items[:-1]:
                h.done[k] = v
            h.save(items[-1][0], items[-1][1])
        elif hasattr(h, "save"):
            h.save("stage", h.done.get("stage", "ready"))
    except BaseException:
        h.done.clear()
        h.done.update(before)
        raise
    return True


def clear_live_exception(h, *, clear_prior_down=True, set_stopped=None, remove_stopped=False,
                         remove_prior=False, drop_candidate=False, drop_refused=False, stage=None):
    """Clear the Live-exception / outage record in one atomic save.
    Always removes priorLiveDown, giveUpLive, and giveUpLiveNonce, plus priorDown
    when clear_prior_down is True. When clear_prior_down is True (an `up` answer)
    and the old web unit is active, stoppedWhileDown is removed in the same atomic
    save; an `up` while the old web unit is inactive cannot come from it and
    leaves stoppedWhileDown intact. Optionally clears the full stop record,
    stopped, candidate..plan, refused, or updates stage in the same write."""
    remove = list(STOP_RECORD_FIELDS if remove_prior else (OUTAGE_FIELDS if clear_prior_down else LIVE_EXCEPTION_FIELDS))
    if clear_prior_down and h.done.get("stoppedWhileDown") and hasattr(h, "id") and hasattr(h, "active"):
        unit = f"pirate-web2-{h.id}.service"
        try:
            unit_active = bool(h.active(unit))
        except (Stop, OSError):
            unit_active = True  # Safe side: cannot confirm unit is inactive on an "up" answer.
        if unit_active:
            remove.append("stoppedWhileDown")
    updates = {}
    if remove_stopped:
        remove.extend(("stopped", "stoppedWhileDown"))
    elif set_stopped is not None:
        updates["stopped"] = set_stopped
    if drop_candidate:
        cand_keys = AFTER_COPY[AFTER_COPY.index("candidate"):]
        if any(k in h.done for k in cand_keys):
            remove.extend(cand_keys)
            updates["attempt"] = h.attempt() + 1 if hasattr(h, "attempt") else h.done.get("attempt", 1) + 1
    if drop_refused:
        remove.append("refused")
    if stage is not None:
        updates["stage"] = stage
    return write_stop_record(h, updates, remove=tuple(dict.fromkeys(remove)))

# Work that only the running version finishes, web2-live-paid-state.ts and web2-reward-payment-state.ts.
UNFINISHED = {
    "web2_live_capture_active": "A live is running or being prepared, and the upgrade would cut it off for good. Repeat the command when it has ended.",
    "web2_live_paid_capture_active": "A live is running or being prepared. Repeat the command when it has ended.",
    "web2_live_paid_replay_unsettled": "The replay of an ended live is not finished. The running site finishes it by itself, or gives it up when "
                                       "the replay expires. Repeat the command some minutes later.",
    "web2_live_paid_quote_open": "Someone may be paying for a live. Repeat the command some minutes later.",
    "web2_live_paid_purchase_outstanding": "A live is paid but was never started. The host can go live with it now; repeat the command "
                                            "when that live has ended. Or the host opens Live again from about 4 days after the payment: the "
                                            "site then releases it, and it can no longer be used. Then repeat the command. Waiting alone does not help.",
    "web2_upgrade_old_reward_payment_in_flight": "A prize payment that was opened in the wallet is not settled, and the new version cannot settle it. "
                                                 "Settle it on the running site until it is confirmed or cancelled, then repeat the command. "
                                                 "If the wallet refuses, stop and ask for help. Do not pay the prize by hand.",
    "web2_upgrade_reward_drawing_opening": "A prize drawing is being opened. Repeat the command once it is open or finished.",
    "web2_upgrade_reward_drawing_closing_soon": "A prize drawing closes within 60 minutes. Repeat the command once it has been drawn.",
    "web2_upgrade_reward_drawing_sealing": "A prize drawing is closing or being sealed. Repeat the command once it has been drawn.",
    "web2_upgrade_reward_drawing_awaiting_draw": "A prize drawing is sealed and waiting to be drawn. Repeat the command once it has been drawn.",
    "web2_upgrade_reward_drawing_overdue": "A prize drawing passed its deadline and has not finished yet. Repeat the command once it has settled or been marked missed.",
}
# The upgrade tool would refuse this too, but only after the stop.
UNREADABLE = "The database of the site could not be read, so it is not known if work is unfinished. Nothing was stopped or changed. "
DOWN_GIVABLE = frozenset(("web2_live_paid_capture_active", "web2_live_paid_replay_unsettled", "web2_live_capture_active"))


def utc_words(iso):
    return re.sub(r"\.\d+Z$|Z$", " UTC", iso.replace("T", " "))


SAFE_LIVE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")


def live_give_up_payload(code, detail):
    if code not in DOWN_GIVABLE or not isinstance(detail, dict):
        return None
    live_id = detail.get("id")
    if not isinstance(live_id, str) or not SAFE_LIVE_ID.fullmatch(live_id):
        return None
    paid = code != "web2_live_capture_active"
    state = detail.get("state")
    if state not in ("preparing", "live", "ended"):
        return None
    replay_until = detail.get("replayUntil") if isinstance(detail.get("replayUntil"), str) else None
    payment_state = detail.get("paymentState")
    if payment_state not in ("none", "releasable", "spent", "unknown"):
        payment_state = "none" if not paid else "unknown"
    if not paid:
        payment_state = "none"
    active_upload = bool(detail.get("activeUpload"))
    if code == "web2_live_paid_capture_active":
        if state == "preparing":
            loss = f"Paid Live {live_id} is recorded as being prepared. Giving it up ends that broadcast start before it goes on air."
        else:
            loss = f"Paid Live {live_id} is recorded as running. Giving it up ends that broadcast for good and may lose unconfirmed pieces and its replay."
    elif code == "web2_live_paid_replay_unsettled":
        if active_upload:
            loss = f"Ended paid Live {live_id} still has unfinished media uploads for its replay. Giving it up may lose those unconfirmed pieces and that replay."
        else:
            loss = f"The replay of ended paid Live {live_id} is unfinished. Giving it up may lose that replay; the broadcast already ended."
    else:
        if state == "preparing":
            loss = f"Free Live {live_id} is recorded as being prepared. Giving it up ends that broadcast start for good."
        else:
            loss = f"Free Live {live_id} is recorded as running. Giving it up ends that broadcast for good."
    if payment_state == "none":
        payment = "Payment: no payment was made for this Live."
    elif payment_state == "releasable":
        payment = "Payment: no playlist was confirmed for this preparing start, so retiring the failed start may still release its payment for reuse if enough paid storage remains."
    elif payment_state == "spent":
        payment = "Payment: its payment was already used and cannot be reused."
    else:
        payment = "Payment: whether its payment can be reused could not be determined from the local database."
    if paid:
        if replay_until:
            replay_part = (f"Its planned replay window ends at {utc_words(replay_until)}." if state == "preparing"
                           else f"Its replay expires at {utc_words(replay_until)}.")
        else:
            replay_part = "When its replay expires could not be read from the local database."
        storage = f"Replay and storage: {replay_part} When its paid storage funding expires is not stored in the local database (unknown offline)."
        kept = "Not lost: already stored and confirmed pieces, any separate waiting paid Live or open quote, and the rest of the community's data stay untouched. The database is not changed, so a way back to the old version still works."
    else:
        if replay_until:
            storage = f"Replay: its replay window ends at {utc_words(replay_until)}; no paid storage was purchased."
        else:
            storage = "Replay: when its replay window ends could not be read; no paid storage was purchased."
        kept = "Not lost: already stored pieces and the rest of the community's data stay untouched. The database is not changed, so a way back to the old version still works."
    payload = {
        "id": live_id,
        "code": code,
        "paid": paid,
        "state": state,
        "replayUntil": replay_until,
        "storageFundingUntil": None,
        "paymentState": payment_state,
        **({"activeUpload": True} if active_upload else {}),
        "consequences": [loss, payment, storage, kept],
    }
    return {
        "schema": "pirate.web2-live-give-up/1",
        **payload,
        "consequenceSha256": canonical_digest(payload),
    }


def down_live_words(code, detail, giving_up):
    payload = live_give_up_payload(code, detail)
    if payload is None:
        return "The site is down and has an unfinished Live whose state or id could not be read safely from the local database. Nothing was stopped or changed."
    summary = " ".join(payload["consequences"])
    if giving_up:
        return f"The site is down and --give-up-live was given. {summary}"
    return f"The site is down, so it cannot finish this Live. {summary} Repeat with --give-up-live {payload['id']} to install this repair anyway."
WHY = {
    "full": "It is copied beside the backups to look at it, and there is no room. Free or add space on that disk, then repeat the command.",
    "busy": "The site wrote to it during every try. Repeat the command, best when few people use the site.",
    None: "Repeat the command. If it says this again, the database may be damaged. Ask for help before you upgrade.",
}


def valid_names(facts):
    names = facts["names"]
    if type(names["hns"]) is not bool or type(names["ens"]) is not bool:
        return False
    if "hostnameMode" not in facts:
        return names.keys() == {"hns", "ens"} and "primaryPlacement" not in facts
    if (facts["hostnameMode"] != "hns-primary" or names.keys() != {"hns", "ens", "primary"}
            or not names["hns"] or facts["writer"] not in (None, "here")):
        return False
    primary = names["primary"]
    pins, name, placement = primary["allowedSpkiSha256"], primary["name"], facts["primaryPlacement"]
    fields = {"ingressSha256", "records"}
    if facts["writer"] == "here":
        fields.update(("liveSha256", "writerSha256"))
        if not all(HEX.fullmatch(placement[k]) for k in ("liveSha256", "writerSha256")):
            return False
    return (primary.keys() == {"name", "tlsCertSha256", "allowedSpkiSha256"}
            and hns_name(primary["name"], None) and facts["origin"] == "https://" + primary["name"]
            and HEX.fullmatch(primary["tlsCertSha256"]) and type(pins) is list and 1 <= len(pins) <= 2
            and all(HEX.fullmatch(pin) for pin in pins) and len(set(pins)) == len(pins)
            and placement.keys() == fields and HEX.fullmatch(placement["ingressSha256"])
            and placement["records"] == [f"{name}. A {facts['serverIpv4']}", *(f"_443._tcp.{name}. TLSA 3 1 1 {pin}" for pin in pins)])


def refusal(stderr):
    """The name that the upgrade tool gave to its refusal, if it gave one."""
    found = re.search(rb"^(?:\w*Error)(?: \[\w+\])?: (web2_[a-z0-9_]{2,90})\b", stderr, re.M)
    return found[1].decode() if found else None


def spare_ports():
    with socket.socket() as one, socket.socket() as two:
        for s in (one, two):
            s.bind(("127.0.0.1", 0))
        return [one.getsockname()[1], two.getsockname()[1]]


def low_ports_restricted():
    """Caddy gets no capability when it serves two names, so it needs a low floor."""
    return int(Path("/proc/sys/net/ipv4/ip_unprivileged_port_start").read_text()) > 80


def port_free(port):
    for family, address in ((socket.AF_INET, "0.0.0.0"), (socket.AF_INET6, "::")):
        try:
            with socket.socket(family) as s:
                s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                if family == socket.AF_INET6:
                    s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
                s.bind((address, port))
        except OSError as error:
            # A machine without IPv6 has no IPv6 listener. Any other doubt counts.
            if not (family == socket.AF_INET6 and error.errno in (errno.EAFNOSUPPORT, errno.EADDRNOTAVAIL)):
                return False
    return True


def healthy(facts):
    """Probe the running site, including when the next upgrade has no facts yet."""
    origin = facts["origin"]
    if facts.get("hostnameMode") == "hns-primary":
        return healthy_at(origin, facts.get("primaryAddress", "127.0.0.1"), facts)
    return healthy_at(origin, "127.0.0.1") or healthy_at(origin)


NO_CONNECTION_ERRNOS = frozenset((errno.ECONNREFUSED, errno.EHOSTUNREACH, errno.ENETUNREACH, errno.EADDRNOTAVAIL))


def live_probe_at(origin, address=None, primary=None):
    """Distinguish a healthy site (`up`), no TCP listener/connection at all
    (`no_connection`), and any ambiguous outcome (`unclear`: accepted TCP with
    TLS/cert error, timeout, non-200 HTTP, malformed JSON, or unhealthy /health)."""
    site = urlsplit(origin)
    port = site.port or 443
    if primary is not None:
        certificate = primary.get("primaryCertificate")
        identity = primary["names"]["primary"]
        if (address != "127.0.0.1" or site.hostname != identity["name"] or not isinstance(certificate, str)
                or hashlib.sha256(certificate.encode()).hexdigest() != identity["tlsCertSha256"]):
            return "unclear"
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        try:
            context.load_verify_locations(cadata=certificate)
            leaf = ssl.PEM_cert_to_DER_cert(certificate)
        except (OSError, ValueError):
            return "unclear"
    else:
        context = None
    asked = http.client.HTTPSConnection(site.hostname, port, timeout=15, context=context)
    try:
        try:
            plain = socket.create_connection((address or site.hostname, port), timeout=15)
        except ConnectionRefusedError:
            return "no_connection"
        except (TimeoutError, socket.timeout):
            return "unclear"
        except OSError as error:
            return "no_connection" if error.errno in NO_CONNECTION_ERRNOS else "unclear"
        try:
            asked.sock = (context or ssl.create_default_context()).wrap_socket(plain, server_hostname=site.hostname)
            if primary is not None and asked.sock.getpeercert(binary_form=True) != leaf:
                return "unclear"
        except BaseException:
            plain.close()
            raise
        asked.request("GET", "/health")
        reply = asked.getresponse()
        body = json.loads(reply.read(65536)) if reply.status == 200 else None
        if (isinstance(body, dict) and body.get("schema") == "pirate.community-application/1"
                and body.get("infrastructure") == "provisioned" and body.get("signIn") == "available"):
            return "up"
        return "unclear"
    except (OSError, ValueError, http.client.HTTPException):
        return "unclear"
    finally:
        asked.close()


def healthy_at(origin, address=None, primary=None):
    """The community itself must answer, not only its public listener. With an
    address, ask there, under the site's own name and certificate."""
    return live_probe_at(origin, address, primary) == "up"


def writer_digest(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with open(fd, "rb") as f:
            return hashlib.file_digest(f, "sha256").hexdigest() if stat.S_ISREG(os.fstat(fd).st_mode) else None
    except OSError:
        return None


# Match the author unit's account and ExecStartPre inputs. A running author
# can still answer after losing access to its separate, root-owned copy.
AUTHOR_UID = 986
AUTHOR_ACCESS = """
import json, os, sys
root, config = sys.argv[1:]
directories, files = json.load(sys.stdin)
for directory in directories:
    if not os.access(directory, os.R_OK | os.X_OK):
        sys.exit(1)
for path in [config, *(os.path.join(root, key) for key in files)]:
    os.close(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK))
sys.exit(0 if os.access(os.path.join(root, "toolchain/node"), os.X_OK) else 1)
"""


def private_units(h, stage, pins, running=True):
    reason = "private_live_playback_unavailable"
    for name, pin in pins.items():
        h.get(stage / name, pin, reason)

    def trusted(path, directory=False):
        info = path.lstat()
        require(info.st_uid == 0 and not info.st_mode & 0o022 and path.resolve(strict=True) == path and
                (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode) and info.st_nlink == 1), reason)

    config = Path("/etc/pirate-live-author") / h.id / "private-author.json"
    root = Path("/opt/pirate-live-author") / h.id
    control = Path("/run/pirate-live-author") / h.id / "author.sock"
    for directory in (*config.parents, *control.parents, *root.parents, root):
        trusted(directory, True)
    trusted(config)
    require(writer_digest(config) == pins[config.name], reason)
    record = json.loads(config.read_bytes())
    files = record["files"]
    require(all(record["bootstrap"]["files"][key] == pin for key, pin in files.items()), reason)
    seen, directories = set(), []
    def failed(error):
        raise error
    for folder, dirs, names in os.walk(root, onerror=failed):
        directories.append(folder)
        for name in dirs:
            trusted(Path(folder, name), True)
        for name in names:
            path = Path(folder, name)
            trusted(path)
            key = str(path.relative_to(root))
            require(writer_digest(path) == files[key], reason)
            seen.add(key)
    require(seen == files.keys() and {"toolchain/node", "source/deploy/bee-writer/private-live-author.ts"} <= seen, reason)
    require(pwd.getpwuid(AUTHOR_UID).pw_shell in ("/usr/sbin/nologin", "/bin/false"), reason)
    try:
        access = subprocess.run([PYTHON, "-I", "-B", "-c", AUTHOR_ACCESS, root, config],
                                input=json.dumps([directories, list(files)]).encode(), cwd="/", env={}, timeout=30,
                                user=AUTHOR_UID, group=AUTHOR_UID, extra_groups=[],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        raise Stop(reason) from None
    require(access.returncode == 0, reason)
    info = control.lstat()
    require(stat.S_ISSOCK(info.st_mode) and info.st_uid == 1000 and info.st_nlink == 1 and
            stat.S_IMODE(info.st_mode) == 0o600 and any(row.split()[3:] and row.split()[3:6] == ["00010000", "0001", "01"]
            and row.split()[7:] == [str(control)] for row in Path("/proc/net/unix").read_text().splitlines()), reason)
    for stem, name in (("pirate-live", "private-live-units.json"), ("pirate-live-author", "private-author-units.json")):
        pair = json.loads(h.get(stage / name, pins[name], reason))
        sock = stem + ".socket"
        require(h.show(sock, "ActiveState") == "active" and h.show(sock, "SubState") == "listening", reason)
        instance = stem + "@setup.service"  # As in setup: systemd shows a template only with some instance.
        if running:
            instances = h.run(["/usr/bin/systemctl", "list-units", "--plain", "--no-legend", "--state=running",
                               stem + "@*.service"]).stdout.decode().splitlines()
            found = [line.split()[0] for line in instances if line.strip()]
            require(len(found) == 1, reason, program=stem)
            instance = found[0]
        require(instance.startswith(stem + "@") and instance.endswith(".service"), reason)
        for unit, fragment, key in ((sock, sock, "socket"), (instance, stem + "@.service", "service")):
            path = SYSTEM / fragment
            trusted(path)
            require(path.read_bytes() == pair[key].encode() and h.show(unit, "FragmentPath") == str(path)
                    and h.show(unit, "NeedDaemonReload") == "no" and not h.show(unit, "DropInPaths"), reason)


def live_down_status(h, ignore_stopped=False):
    """For the Live exception, require DOWN_WAIT of continuous confirmed outage
    (`down`). Any healthy answer (`up`) or ambiguous probe (`unclear`: accepted
    TCP with non-200, TLS error, timeout, bad JSON, unhealthy /health) ends the
    wait immediately so nothing is treated as down."""
    if not ignore_stopped and h.done.get("stopped") and not h.done.get("priorLiveDown"):
        return "up"
    deadline = time.monotonic() + DOWN_WAIT
    probes = 0
    while True:
        state = h.live_probe()
        if state != "down":
            return state
        probes += 1
        if time.monotonic() >= deadline and (probes >= 2 or DOWN_WAIT <= 0):
            return "down"
        time.sleep(3)


def site_down(h, ignore_stopped=False):
    """No answer for a minute, so that one lost answer never counts. A site that
    this upgrade has stopped itself was down only if the switch saw that. While
    a Live-exception record exists, only the three-state probe may be used, and
    an `up` or `unclear` answer clears the record at once and refuses."""
    if has_live_exception(h):
        give_up = h.done.get("giveUpLive")
        state = live_down_status(h, ignore_stopped=ignore_stopped)
        if state == "down":
            return True
        clear_live_exception(h, clear_prior_down=(state == "up"))
        if state == "unclear":
            raise Stop("live_work_site_state_unclear", **({"liveId": give_up} if give_up else {}),
                       next="The site's state could not be confirmed as down (it answered with an error, a certificate problem, or timed out). Nothing was stopped or changed.")
        return False
    if not ignore_stopped and h.done.get("stopped") and not h.done.get("priorDown"):
        return False
    deadline = time.monotonic() + DOWN_WAIT
    probes = 0
    while not h.site_up():
        probes += 1
        if time.monotonic() >= deadline and (probes >= 2 or DOWN_WAIT <= 0):
            return True
        time.sleep(3)
    return False


def private_proofs(h, generation, repair=False):
    """The site's own connection starts both programs, so a site that is down has
    none. With `repair` such a site needs only what the next start uses, and the
    answer is empty. check_private_boot looks at both once the new version is open."""
    try:
        return private_answers(h, generation, True)
    except Stop as stop:
        if not repair or stop.reason != "private_live_playback_unavailable" or not site_down(h):
            raise
    return private_answers(h, generation, False)


def private_answers(h, generation, running):
    incompatible, unavailable = "private_live_writer_incompatible", "private_live_playback_unavailable"
    expected = h.done.get("release", {}).get("writerFiles") or {}
    require(set(expected) == set(WRITER_FILES), incompatible)
    try:
        journal = json.loads((SETUP / h.id / "steps.json").read_bytes())
        stage, pins = journal["prepare"]["host"], journal["playback"]["files"]
        require(stage == journal["playback"]["host"] and set(pins) == {
            "private-live.json", "private-live-units.json", "private-author.json", "private-author-units.json"
        } and all(HEX.fullmatch(pin) for pin in pins.values()), unavailable)
        private_units(h, Path(stage), pins, running)
        answer = h.helper("private-playback", current=h.facts["service"], stage=stage, pins=pins, running=running,
                          originalBootstrap=str(KEYS / h.id / "signed/bootstrap.json"), generation=generation,
                          liveSha256=h.facts["primaryPlacement"]["liveSha256"], writerFiles=expected)
    except (Stop, OSError, ValueError, KeyError, TypeError, IndexError, AttributeError) as error:
        program = error.facts.get("program") if isinstance(error, Stop) else None
        raise Stop(unavailable, **({"program": program} if program else {})) from None
    require(answer != {"code": incompatible}, incompatible,
            next="Keep the current writer. This release cannot use the same writer on upgrade and return.")
    if not running:
        require(answer == {"code": None, "application": None, "reader": None}, unavailable)
        return []
    require(isinstance(answer, dict) and set(answer) == {"code", "application", "reader"} and answer["code"] is None
            and all(isinstance(answer[k], str) and HEX.fullmatch(answer[k]) for k in ("application", "reader"))
            and answer["application"] != answer["reader"], unavailable)
    return [answer["application"], answer["reader"]]


def check_private_boot(h, stage):
    facts = h.facts or {}
    if facts.get("hostnameMode") == "hns-primary" and facts.get("writer") == "here":
        generation = facts["nextGeneration" if stage == "done" else "generation"]
        fresh = private_proofs(h, generation, repair=stage == "rolled_back")
        before = h.done.get("privateBoot")  # Empty if the site was down.
        unchanged = stage == "rolled_back" and fresh == before
        require(before is not None and (unchanged or not set(fresh).intersection(before)),
                "private_live_playback_unavailable", 5)


def local_listening(port):
    try:
        with socket.socket() as s:
            s.settimeout(1)
            return s.connect_ex(("127.0.0.1", port)) == 0
    except OSError:
        return False


def writer_stamp_matches(system=None, library=None, etc=None, state=None):
    system, library, etc, state = system or SYSTEM, library or WRITER_LIB, etc or WRITER_ETC, state or WRITER_STATE
    parts = [writer_digest(p) for p in (
        system / WRITER_UNIT, library / "bee-proxy.mjs", library / "viewer-pieces.mjs", etc / "public.json", library / "node")]
    if None in parts:
        return False
    wanted = json.dumps(hashlib.sha256("".join(parts).encode()).hexdigest(), separators=(",", ":")).encode()
    try:
        at = os.open(state, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        return False
    try:
        folder = os.fstat(at)
        if (folder.st_uid, folder.st_gid) != (os.geteuid(), os.getegid()) or stat.S_IMODE(folder.st_mode) != 0o700:
            return False
        fd = os.open("started-pirate-writer-proxy.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=at)
        with open(fd, "rb") as f:
            info = os.fstat(fd)
            return (stat.S_ISREG(info.st_mode) and (info.st_uid, info.st_gid) == (os.geteuid(), os.getegid())
                    and stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1 and f.read(128) == wanted)
    except OSError:
        return False
    finally:
        os.close(at)


class Host(Machine):
    low_ports_restricted = staticmethod(low_ports_restricted)
    warned = False
    writer_noted = False
    give_up_live = None
    live_down_confirmed = False
    live_needed_down = False
    live_give_up = None
    live_approval_required = False
    live_noted = False

    def live_probe(self):
        """Return `up`, `down`, or `unclear` for the Live exception. Only a
        stopped/failed/missing unit with no listener, or no TCP connection at
        all, counts as `down`. Any accepted TCP connection that fails TLS,
        times out, or returns an unhealthy /health answer counts as `unclear`."""
        facts = self.facts
        origin = facts["origin"]
        port = urlsplit(origin).port or 443
        if facts.get("hostnameMode") == "hns-primary":
            state = live_probe_at(origin, facts.get("primaryAddress", "127.0.0.1"), facts)
            if state == "no_connection":
                return "down" if port_free(port) else "unclear"
            return state
        local = live_probe_at(origin, "127.0.0.1")
        if local != "no_connection":
            return local
        unit = f"pirate-web2-{self.id}.service"
        try:
            active_state = self.show(unit, "ActiveState", seconds=5)
            load_state = self.show(unit, "LoadState", seconds=5)
        except (Stop, OSError):
            active_state, load_state = "", ""
        unit_stopped = active_state in ("inactive", "failed") or load_state == "not-found"
        if unit_stopped and port_free(port):
            return "down"
        remote = live_probe_at(origin)
        if remote == "no_connection":
            return "down" if port_free(port) else "unclear"
        return remote

    def site_down_live(self, ignore_stopped=False):
        return live_down_status(self, ignore_stopped=ignore_stopped)

    def hold_updates(self, down=False):
        """To the end, except while the owner is awaited. An update can restart the key agent."""
        def waiting():
            say(status="waiting_for_system_update", next="The server is updating itself. The command goes on by itself afterwards.")
        if not down:
            self.updates.write_rules(self.id)
        if not self.updates.hold(UPDATE_WAIT[down], waiting):
            require(down, "system_update_running", next="The server is still updating itself. The site was not stopped. Repeat the command later.")
            say(warning="system_update_still_runs", next="The site is down, so the upgrade goes on beside the update.")

    def check_space(self):
        """What the release's own check wants, and a little more. That check comes
        after the stop, so a refusal there costs an outage. Then every other disk
        that is written: without room for the receipts, not even the old site
        could be started again. The copy of the database to look at it goes to the
        maintenance folder, before the others are made there."""
        f = self.facts
        try:
            size = int(self.as_service(["size", f["databaseDirectory"]]))
            copies = f["databaseCopies"]  # From packages/community-media/room.ts.
            needs = [(f["maintenanceDirectory"], copies["maintenance"] * size), (f["databaseDirectory"], copies["database"] * size),
                     *((p, 0) for p in (f["stateRoot"], f["bindingDirectory"], self.done["place"]["root"], *self.docker_folders(),
                                     RECORDS, SETUP, KEYS, SYSTEM))]
        except (Stop, OSError, ValueError, KeyError, TypeError, AttributeError) as error:
            raise Stop("disk_space_unknown", cause=getattr(error, "reason", type(error).__name__),
                       next="The space that the upgrade needs cannot be read. Nothing was stopped or changed.") from None
        require_space(needs, SPACE_MARGIN, [(RUNTIME, 0)])
        if self.warned:
            return  # This runs up to three times in one command.
        self.warned = True
        if mounts := discard_mounts(folder for folder, _ in needs):
            say(warning="disk_mounted_with_discard", mounts=mounts, next="The upgrade deletes large files. On a slow disk with discard that can stall "
                "the site or the server. The upgrade goes on. The upgrade guide says how to remove discard, best before the upgrade.")
        if mounts := self.updates.boot_mounts():
            say(warning="server_start_needs_boot_mounts", mounts=mounts, next="After a power cut this server may not start far enough for a login, "
                "because it insists on these mounts. The upgrade goes on. The server guide says how to add nofail.")
        self.tell_post_room()

    def tell_post_room(self):
        """New posts stop earlier than an upgrade does. The operator hears it here,
        before anyone signs, and not from members afterwards."""
        try:
            row = self.helper("post-room", service=self.facts["service"])
            left, low = row["left"], row["low"]
            require(type(left) is int and type(low) is bool, "post_room_unexpected")
        except (Stop, OSError, ValueError, KeyError, TypeError):
            return say(warning="post_room_unknown", next="The room for new posts cannot be read. The upgrade goes on. While that lasts, the site takes no new posts.")
        def words(size):
            return f"{size / GIB:.1f} GiB"
        out = "Use a larger disk, or wait: when room for new posts falls below 5 GiB, local copies of ordinary videos older than 30 days are removed once confirmed in external storage."
        if left <= 0:
            say(warning="no_room_for_new_posts", missingBytes=-left, next=f"After the upgrade the disk has no room for new posts and new Lives. "
                f"{words(-left)} more must be free. The rest of the site works, and the upgrade goes on. {out}")
        elif low:
            say(warning="little_room_for_new_posts", leftBytes=left, next=f"After the upgrade about {words(left)} are left for new posts. "
                f"Then new posts and new Lives stop. The upgrade goes on. {out}")

    def check_live(self):
        """While the site runs, so that it can finish the work and nobody has to
        approve again. On a site proven down by sustained outage confirmation,
        waiting paid orders and open quotes are kept for the repaired release,
        and one named blocking Live can be given up after fresh owner approval
        of that exact Live and its consequences."""
        stopped = bool(self.done.get("stopped"))
        candidate_row = self.done.get("candidate")
        candidate_give_up = candidate_row.get("giveUpLive") if isinstance(candidate_row, dict) else None
        give_up = self.done.get("giveUpLive") if stopped else self.give_up_live
        if not stopped and not give_up:
            row = self.helper("live-work", service=self.facts["service"])
            code = row.get("code")
            if code is None:
                self.live_down_confirmed = False
                self.live_needed_down = False
                self.live_give_up = None
                clear_live_exception(self, clear_prior_down=True)
                return
            require(code not in ("web2_live_paid_state_unavailable", "web2_live_state_unavailable"), "live_work_unknown", code=code,
                    next=UNREADABLE + WHY[row.get("why")])
        else:
            row, code = None, None
        if stopped:
            # Separate confirmed outage evidence is required for the Live exception, never single-probe priorDown.
            if self.done.get("priorLiveDown"):
                probe = self.live_probe()
                down, unclear = probe == "down", probe == "unclear"
            else:
                probe = self.live_probe() if give_up else None
                down, unclear = False, probe == "unclear"
        else:
            probe = live_down_status(self)
            down, unclear = probe == "down", probe == "unclear"
            self.live_down_confirmed = down
        if unclear:
            self.live_down_confirmed = False
            clear_live_exception(self, clear_prior_down=False)
            raise Stop("live_work_site_state_unclear", **({"liveId": give_up} if give_up else {}),
                       next="The site's state could not be confirmed as down (it answered with an error, a certificate problem, or timed out). Nothing was stopped or changed.")
        if not down:
            self.live_down_confirmed = False
            clear_live_exception(self, clear_prior_down=(probe == "up"))
            if give_up or (stopped and isinstance(candidate_give_up, dict)):
                live_id = give_up or (candidate_give_up.get("id") if isinstance(candidate_give_up, dict) else None)
                raise Stop("give_up_live_requires_down_site", **({"liveId": live_id} if live_id else {}),
                           next="The site is running, so --give-up-live cannot be used. End the Live on the running site and repeat without --give-up-live.")
            if row is None:
                row = self.helper("live-work", service=self.facts["service"])
                code = row.get("code")
                require(code not in ("web2_live_paid_state_unavailable", "web2_live_state_unavailable"), "live_work_unknown", code=code,
                        next=UNREADABLE + WHY[row.get("why")])
            until = row.get("until")
            require(code is None, "live_work_unfinished", code=code, **({"until": until} if until else {}),
                    next=UNFINISHED.get(code, "The state of the lives does not fit this site. Repeating does not help."))
            return
        row = self.helper("live-work", service=self.facts["service"], siteDown=True,
                          **({"giveUpLive": give_up} if give_up else {}))
        code, until = row.get("code"), row.get("until")
        require(code not in ("web2_live_paid_state_unavailable", "web2_live_state_unavailable"), "live_work_unknown", code=code,
                next=UNREADABLE + WHY[row.get("why")])
        if code is not None:
            blocking = row.get("blocking") if isinstance(row.get("blocking"), dict) else None
            live_id = blocking.get("id") if blocking else None
            replay_until = blocking.get("replayUntil") if blocking else None
            payment_state = blocking.get("paymentState") if blocking else None
            note = (down_live_words(code, blocking, False) if code in DOWN_GIVABLE and blocking
                    else UNFINISHED.get(code, "The state of the lives does not fit this site. Repeating does not help."))
            raise Stop("live_work_unfinished", code=code,
                       **({"until": until} if until else {}),
                       **({"liveId": live_id} if live_id else {}),
                       **({"replayUntil": replay_until} if replay_until else {}),
                       **({"paymentState": payment_state} if payment_state else {}),
                       next=note)
        abandoned = row.get("abandoned") if isinstance(row.get("abandoned"), dict) else None
        waiting = row.get("waitingOrders") if isinstance(row.get("waitingOrders"), dict) else None
        if give_up and not abandoned and not stopped:
            raise Stop("give_up_live_not_needed", liveId=give_up,
                       next="No blocking Live with that id was found. Waiting payments stay untouched and do not need --give-up-live. Repeat without --give-up-live.")
        payload = live_give_up_payload(abandoned.get("code"), abandoned) if abandoned else None
        if abandoned:
            require(payload is not None, "live_work_unfinished", code=abandoned.get("code"),
                    next="The site is down and has an unfinished Live whose state or id could not be read safely from the local database. Nothing was stopped or changed.")
            self.live_give_up = payload
            if getattr(self, "live_approval_required", False):
                candidate_row = self.done.get("candidate")
                approved = candidate_row.get("giveUpLive") if isinstance(candidate_row, dict) else None
                if not (isinstance(approved, dict)
                        and self.owner_approved()
                        and approved.get("id") == payload["id"]
                        and approved.get("code") == payload["code"]
                        and approved.get("consequenceSha256") == payload["consequenceSha256"]
                        and isinstance(approved.get("approvalNonce"), str)
                        and HEX.fullmatch(approved["approvalNonce"])):
                    if not stopped:
                        clear_live_exception(self, clear_prior_down=True, drop_candidate=True)
                    raise Stop("owner_approval_needed_again", liveId=payload["id"],
                               next="The owner must freshly approve giving up this exact Live and its current consequences on the approval page before anything is stopped.")
        else:
            self.live_give_up = None
        if abandoned or waiting:
            self.live_needed_down = True
        if not self.live_noted:
            if abandoned:
                say(warning="live_given_up", code=abandoned.get("code"), liveId=abandoned.get("id"),
                    **({"replayUntil": abandoned["replayUntil"]} if abandoned.get("replayUntil") else {}),
                    storageFundingUntil=None,
                    **({"paymentState": abandoned["paymentState"]} if abandoned.get("paymentState") else {}),
                    next=down_live_words(abandoned.get("code"), abandoned, True))
            if waiting:
                parts = []
                if waiting.get("paid"):
                    parts.append("a paid but unused Live" if waiting["paid"] == 1 else f"{waiting['paid']} paid but unused Lives")
                if waiting.get("quote"):
                    parts.append("an open Live quote")
                if parts:
                    say(warning="live_waiting_order_kept", waitingOrders=waiting,
                        next=f"The site is down with {' and '.join(parts)}. Nothing is given up: the database is unchanged and the repaired release goes on with it.")
            if abandoned or waiting:
                self.live_noted = True

    def drawing_container_running(self):
        """Whether the installed container that runs scheduled drawings is running.
        If its state cannot be read, assume running so drawing protection stays on."""
        containers = (self.facts or {}).get("containers")
        if not isinstance(containers, list) or not containers:
            return True
        names = [c.get("name") for c in containers if isinstance(c, dict)]
        if not names or not all(isinstance(n, str) and n for n in names):
            return True
        try:
            res = self.docker("inspect", "--type", "container", *names, check=False, seconds=15)
            if res.returncode != 0:
                return True
            rows = json.loads(res.stdout)
            if not isinstance(rows, list) or len(rows) != len(names):
                return True
            return not all(
                isinstance(row, dict) and isinstance(row.get("State"), dict) and row["State"].get("Running") is False
                for row in rows
            )
        except (Stop, OSError, ValueError, TypeError, AttributeError):
            return True

    def check_rewards(self):
        if self.done.get("stopped"):
            running = self.done.get("priorContainerRunning", True) or self.drawing_container_running()
        else:
            running = self.drawing_container_running()
        row = self.helper("reward-payments", service=self.facts["service"], checkDrawings=running)
        warnings = row.get("warnings") or []
        if warnings:
            say(warning="reward_drawing_time_unknown", drawings=warnings,
                next="A prize drawing row has no usable deadline time, so it did not block this upgrade. Check the drawings page after the upgrade.")
        code, until = row.get("code"), row.get("until")
        require(code != "web2_upgrade_reward_payment_state_unavailable", "reward_payments_unknown", code=code,
                next=UNREADABLE + WHY[row.get("why")])
        note = UNFINISHED.get(code)
        if note and until:
            when = re.sub(r"\.\d+Z$|Z$", " UTC", until.replace("T", " "))
            note = f"{note} Look again at {when}."
        require(code is None, "reward_payment_unfinished", code=code, **({"until": until} if until else {}), next=note)

    def write_stop_record(self, updates=None, remove=()):
        """Persist or clear the stop / Live-exception record in one atomic save."""
        updates = dict(updates or {})
        remove = tuple(k for k in remove if k not in updates)
        if not any(k in self.done for k in remove) and not any(k not in self.done or self.done[k] != v for k, v in updates.items()):
            return False
        before = dict(self.done)
        if self.command and "command" not in self.done:
            self.done["command"] = list(self.command)
        for k in remove:
            self.done.pop(k, None)
        try:
            if "save" in self.__dict__:
                if updates:
                    items = list(updates.items())
                    for k, v in items[:-1]:
                        self.done[k] = v
                    self.save(items[-1][0], items[-1][1])
                else:
                    self.save("stage", self.stage())
            else:
                self.done.update(updates)
                write(self.state / "steps.json", json.dumps(self.done))
        except BaseException:
            self.done.clear()
            self.done.update(before)
            raise
        return True

    def stage(self):
        return self.done.get("stage", "ready")

    def save_stage(self, stage):
        """Going back uses up the owner's approval, in the same write. The page
        takes an approval in its folder for done, so each attempt has its own."""
        if stage in ("done", "rolled_back"):
            check_private_boot(self, stage)
        if stage == "rolled_back":
            clear_live_exception(self, clear_prior_down=False, remove_stopped=True, drop_candidate=True, stage=stage)
        elif stage == "done":
            clear_live_exception(self, clear_prior_down=True, remove_stopped=True, stage=stage)
        else:
            self.save("stage", stage)

    def drop(self, first):
        """Forget this step and all after it. The caller saves."""
        for name in AFTER_COPY[AFTER_COPY.index(first):]:
            self.done.pop(name, None)
        self.done["attempt"] = self.attempt() + 1

    def attempt(self):
        return self.done.get("attempt", 1)

    def owner_approved(self):
        return "owner" in self.done

    def page_tool(self, action, page, pin, **options):
        """The service account can write the files that the page tool reads, and
        they choose the approval and the plan. So compare them before and after
        with what root sent. Those digests are in steps.json."""
        first = self.done["first"]
        def check():
            for path, expected in ((page, pin), (first["config"], first["configSha256"])):
                self.get(path, expected, "approval_input_changed")
        check()
        done = self.release_tool(PAGE, "--action", action, "--config", page, **options)
        check()
        return done

    def installed_facts(self, service):
        """The service account reads its own files for this. Root checks the form of
        each value that it uses later."""
        f = self.helper("facts", current=service)
        def number(value, low, high):
            return type(value) is int and low <= value <= high
        def container(row):
            return (all(isinstance(row[k], str) and re.fullmatch("[A-Za-z0-9][A-Za-z0-9_.-]*", row[k]) for k in ("key", "network"))
                    and row["network"] != "host" and re.fullmatch("[1-9][0-9]*:[1-9][0-9]*", row["user"])
                    and row["argv"] and all(isinstance(a, str) and "\0" not in a for a in row["argv"])
                    and all(p["ip"] == "127.0.0.1" and number(p["host"], 1, 65535) and number(p["container"], 1, 65535) for p in row["ports"]))
        try:
            good = (f["installationId"] == self.id
                    and all(plain_path(f[k]) for k in ("service", "priorRoot", "bindingDirectory", "resourceDirectory", "stateRoot",
                                                       "databaseDirectory", "maintenanceDirectory", "socketDirectory", "controlDirectory"))
                    and f["databaseCopies"].keys() == {"maintenance", "database"} and all(number(n, 1, 9) for n in f["databaseCopies"].values())
                    and number(f["generation"], 1, 2 ** 31) and f["nextGeneration"] == f["generation"] + 1
                    and number(f["priorExpiresAt"], 1, 2 ** 53) and number(f["priorAdmissionExpiresAt"], 1, 2 ** 53)
                    and re.fullmatch("0x[0-9a-fA-F]{64}", f["communityId"]) and valid_names(f)
                    and f["writer"] in (None, "here", "elsewhere")
                    and socket.inet_pton(socket.AF_INET, f["serverIpv4"])
                    and len(f["ports"]) == 2 and all(number(p, 1, 65535) for p in f["ports"])
                    and re.fullmatch(r"https://[a-z0-9.-]+(?::[0-9]+)?", f["origin"]) and f["containers"] and all(map(container, f["containers"])))
        except (KeyError, TypeError, AttributeError, OSError):
            good = False
        require(good, "installed_facts_unexpected")
        # Keep the primary and its placement across attempts. For other changes
        # (including ENS), Copy.look discards the approval and prepares again.
        if self.facts is not None and ("hostnameMode" in f or "hostnameMode" in self.facts or "primary" in self.facts["names"]):
            placement = ("installationId", "communityId", "origin", "hostnameMode", "serverIpv4", "primaryPlacement")
            require(all(same(f.get(k), self.facts.get(k)) for k in placement)
                    and all(same(f["names"].get(k), self.facts["names"].get(k)) for k in ("hns", "primary")),
                    "installed_site_changed")
        return f

    def verify_owner(self):
        """The page tool rebuilds the message, asks the chain about the signature
        again, and checks the last moment to begin."""
        # For example, the owner has connected a bot since the approval.
        require(same(self.installed_facts(self.facts["service"]), self.facts), "installed_site_changed",
                next="The site was not stopped. A repeat prepares the upgrade again and asks the owner again.")
        # Preparation can record the placement. It cannot authorize a stop.
        if "primary" in self.facts["names"]:
            answer = self.helper("primary-approval", current=self.facts["service"])
            if answer != {"reason": None}:
                reason = answer.get("reason") if isinstance(answer, dict) else None
                if reason not in ("hns_primary_approval_missing", "hns_primary_approval_damaged",
                                  "hns_primary_approval_mismatch", "hns_primary_approval_older",
                                  "hns_primary_approval_unreadable"):
                    reason = "hns_primary_trust_unavailable"
                raise Stop(reason, checkedPrimary={**self.facts["names"]["primary"], "origin": self.facts["origin"]})
        self.operation_file()
        row = self.done["owner"]
        verified = json.loads(self.page_tool("verify", row["page"], row["pageSha256"]).stdout)
        record = verified["commitment"]
        require(canonical_digest(record) == row["commitmentSha256"], "owner_approval_changed")
        give_up = self.done.get("giveUpLive") if self.done.get("stopped") else self.give_up_live
        candidate_live = (self.done.get("candidate") or {}).get("giveUpLive")
        if give_up:
            require(isinstance(candidate_live, dict) and candidate_live.get("id") == give_up
                    and isinstance(candidate_live.get("approvalNonce"), str)
                    and HEX.fullmatch(candidate_live["approvalNonce"]), "owner_approval_needed_again")
            if self.done.get("stopped"):
                require(self.done.get("giveUpLiveNonce") == candidate_live["approvalNonce"], "owner_approval_needed_again")
        else:
            require(candidate_live is None, "owner_approval_needed_again")

    def systemctl(self, *args):
        self.run(["/usr/bin/systemctl", *args])

    def show(self, unit, name, seconds=None):
        return self.run(["/usr/bin/systemctl", "show", "--value", "--property=" + name, unit], seconds=seconds).stdout.decode().strip()

    def active(self, unit):
        return self.show(unit, "ActiveState") in ("active", "activating", "reloading", "deactivating")

    def settled_active(self, unit):
        """True if the unit is settled active, False if settled down, None if
        still changing after STOP_WAIT or in an unrecognized state."""
        deadline = time.monotonic() + STOP_WAIT
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                return None
            state = self.show(unit, "ActiveState", seconds=min(SHOW_WAIT, left))
            if state in ("active", "reloading"):
                return True
            if state in ("inactive", "failed"):
                return False
            if state not in ("deactivating", "activating"):
                return None
            left = deadline - time.monotonic()
            if left <= 0:
                return None
            time.sleep(min(1, left))

    def enabled(self, unit):
        """Whether a boot could start the unit. An unknown answer counts as yes."""
        answer = self.run(["/usr/bin/systemctl", "is-enabled", unit], check=False).stdout.decode().strip()
        if os.path.lexists(WANTS / unit) or answer not in ("disabled", "masked"):
            return True
        # A drop-in of another unit can ask for this one without a link. The web
        # unit asks for the agent, and is checked by itself.
        pulled = {name for kind in ("WantedBy", "RequiredBy", "UpheldBy", "BoundBy", "TriggeredBy") for name in self.show(unit, kind).split()}
        return bool(pulled - {f"pirate-web2-{self.id}.service"})

    def reload_needed(self, unit):
        return self.show(unit, "NeedDaemonReload") != "no" or self.show(unit, "FragmentPath") != str(SYSTEM / unit)

    def sync_enablement(self):
        sync_dir(WANTS)

    def read_unit(self, unit):
        path = SYSTEM / unit
        require(path.is_file() and not path.is_symlink(), "installed_unit_missing", unit=unit)
        return path.read_text()

    def write_unit(self, unit, data):
        write(SYSTEM / unit, data, 0o644)

    def terminate(self, unit):
        """`systemctl stop`, so that Restart=on-failure cannot bring the unit back
        after an exit with an error. By default that would also signal Caddy at
        once and kill after 90 seconds, but the service may need 200. A setting
        in /run changes both for this stop only."""
        if not self.active(unit):
            return
        rule = self.stop_rule(unit)
        try:
            rule.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
            write(rule, "[Service]\nKillMode=mixed\nTimeoutStopSec=300\n", 0o644)
            self.systemctl("daemon-reload")
            self.systemctl("stop", unit)
            # The units restart after 5 seconds. Watch for longer than that.
            for _ in range(8):
                require(self.show(unit, "ActiveState") in ("inactive", "failed"), "unit_did_not_stay_stopped", 5, unit=unit)
                time.sleep(1)
        finally:
            self.drop_stop_rule(unit)

    def stop_rule(self, unit):
        return RUNTIME / (unit + ".d") / "90-pirate-upgrade-stop.conf"

    def drop_stop_rule(self, unit):
        """Also called at the start of a run, because a kill can leave the file."""
        rule = self.stop_rule(unit)
        if os.path.lexists(rule):
            rule.unlink()
            try:
                rule.parent.rmdir()
            except OSError as error:
                if error.errno != errno.ENOTEMPTY:
                    raise
            self.systemctl("daemon-reload")

    def leftovers(self):
        """What a service that stopped cleanly has removed or no longer answers on.
        Never removed here."""
        removed, kept = ([Path(self.facts["socketDirectory"]) / f"community-{name}.sock" for name in names] for names in (SOCKETS, KEPT_SOCKETS))
        found = self.present(Path(self.facts["controlDirectory"]) / LOCK, *removed) + self.present(*kept, how="in_use")
        return [p.name for p in found] + [
            f"port-{port}" for port in (80, 443, *self.facts["ports"]) if not port_free(port)]

    def agent_leftovers(self):
        return [p.name for p in self.present(Path(self.done["agent"]["controlDirectory"]) / LOCK)]

    def check_docker(self):
        """The signed policy accepts one exact Docker program. Neither the old nor
        the new release starts with another one."""
        installed, signed = sha256(DOCKER), self.facts["dockerSha256"]
        require(self.facts["docker"] == DOCKER and installed == signed, "docker_client_differs", installed=installed, signed=signed,
                next="Install the Docker packages with the signed digest again. A change of the Docker client needs its own signed "
                     "maintenance operation and is never part of a release upgrade.")

    def writer_running(self):
        try:
            return self.show(WRITER_UNIT, "ActiveState", seconds=5) == "active" and local_listening(WRITER_PORT)
        except (Stop, OSError):
            return False

    def check_writer(self, folder=None):
        """A site with paid Live needs the release's storage writer first. A writer
        on another server cannot be seen here, so only remind the operator."""
        where = (self.facts or {}).get("writer")
        if not where:
            return
        if where == "elsewhere":
            if not self.writer_noted:
                self.writer_noted = True
                say(warning="live_writer_on_another_server",
                    next="Paid Live uses a storage writer on another server, which this command cannot check. "
                         "Make sure that server already runs this release's writer (when no Live is running and no replay is still being prepared, "
                         "in a separate empty folder, not the release folder, run "
                         "`sudo tar -xf /path/to/release-primary.tar --strip-components=4 release/source/deploy/bee-writer && "
                         "sudo /usr/bin/python3 -I -B install-writer.py /path/to/choices.json .`, "
                         "using the full paths to the verified release archive and that server's choices file). The upgrade goes on.")
            return
        command = getattr(self, "command", ())
        source = folder or (Path(command[4]) if len(command) > 4 else None)
        archive = shlex.quote(str(Path(source).resolve() / "release-primary.tar")) if source else "/path/to/release-primary.tar"
        update = (f"sudo tar -xf {archive} --strip-components=4 release/source/deploy/bee-writer && "
                  "sudo /usr/bin/python3 -I -B install-writer.py /etc/pirate-writer/choices.json .")
        expected = self.done.get("release", {}).get("writerFiles") or {}
        if self.facts.get("hostnameMode") == "hns-primary":
            self.done["privateBoot"] = private_proofs(self, self.facts["generation"], repair=True)
            if not self.done["privateBoot"]:
                say(warning="private_live_not_running", next="The site is down, so its two programs for private Live cannot both run. "
                    "Their files, units and sockets are right. The upgrade ends only when both run with the new version.")
        if set(expected) != set(WRITER_FILES) or any(writer_digest(WRITER_LIB / name) != expected[name] for name in WRITER_FILES):
            raise Stop("live_writer_outdated", cause="files_differ", command=update,
                       next="Update the storage writer on this server first, when no Live is running and no replay is still being prepared: "
                            f'in a separate empty folder (not the release folder) run `{update}`, wait for exit 0 with "status": "installed", then repeat this command. The site was not stopped.')
        if not self.writer_running():
            raise Stop("live_writer_not_running", cause="proxy_not_running", command=update,
                       next="The storage writer proxy on this server is not running, did not answer, or is not listening on port 17633. "
                            f"When no Live is running and no replay is still being prepared, run `{update}` in a separate empty folder (not the release folder, or check journalctl -u {WRITER_UNIT}), "
                            "then repeat this command. The site was not stopped.")
        if self.facts.get("hostnameMode") == "hns-primary":
            try:
                admitted = json.loads((WRITER_ETC / "sites.json").read_bytes())
                public = json.loads((WRITER_ETC / "public.json").read_bytes())
                selected = {key: public[key] for key in ("sites", "writerHost", "gatewayHost")}
                require(same(admitted, selected["sites"]) and
                        canonical_digest(selected) == self.facts["primaryPlacement"]["writerSha256"],
                        "live_writer_admission_changed")
            except (OSError, ValueError, KeyError, TypeError):
                raise Stop("live_writer_admission_changed") from None
        if not writer_stamp_matches():
            raise Stop("live_writer_outdated", cause="proxy_outdated", command=update,
                       next="The storage writer on this server still runs an older program. When no Live is running and no replay is still being prepared, "
                            f'in a separate empty folder (not the release folder) run `{update}`, wait for exit 0 with "status": "installed", then repeat this command. The site was not stopped.')

    def approval_expired(self):
        return time.time() * 1000 >= self.done["candidate"]["restartDeadlineAt"]

    def operation_file(self):
        row = self.done["operation"]
        self.get(row["file"], row["sha256"], "operation_file_changed")
        return row["file"]

    def tool(self, action, *flags):
        # If this process is killed while the tool still works, a repeat must wait
        # and not take that for a failure. So only this program shares the locks.
        say(step=action)
        operation = self.done["operation"]
        done = self.release_tool("web2-upgrade-cli.ts", "--config", operation["file"], "--action", action,
                                 "--operation-sha256", operation["sha256"], *flags, docker_group=True, check=False, log=action, share_locks=True)
        if action == "upgrade":
            why = refusal(done.stderr) if done.returncode else None
            if not done.returncode or (why and not self.done.get("refused")):
                self.save("refused", why)
        return done.returncode == 0

    def status(self):
        # With the digest, the tool checks the same bytes that it then uses
        # (web2-upgrade-cli.ts). It does not ask for one by itself.
        done = self.release_tool("web2-upgrade-cli.ts", "--config", self.operation_file(), "--action", "status",
                                 "--operation-sha256", self.done["operation"]["sha256"], docker_group=True, check=False)
        if done.returncode:
            raise Stop("upgrade_state_unreadable", 5)
        return json.loads(done.stdout)

    def verify_agent(self):
        row = json.loads(self.release_tool("web2-host-agent-cli.ts", "--action", "verify-unit", "--config",
                                           self.done["agent"]["config"]).stdout)
        require(row["enabled"] is True, "agent_unit_not_enabled")

    # The unit that repeats this command at boot.
    def boot_unit(self):
        return f"community-upgrade-{self.id}.service"

    def site_up(self):
        """One check, on this server first."""
        return healthy(self.facts)

    def site_answers(self):
        """On this server first: behind some routers a server cannot reach its own
        public address, although visitors can."""
        deadline = time.monotonic() + SITE_WAIT
        while not self.site_up():
            if time.monotonic() >= deadline:
                return False
            time.sleep(3)
        return True

    def reachable(self):
        """Only a warning, because this server may not be able to tell."""
        if self.facts.get("hostnameMode") == "hns-primary":
            return None
        return healthy_at(self.facts["origin"])

    def arm(self):
        """Only what the owner has signed goes on, so it never opens a page. Exit 1
        and 4 mean that the old site runs. Every other end is tried again without a
        limit, because a network or a chain can be away for longer than any."""
        unit = self.boot_unit()
        write(SYSTEM / unit, "\n".join([
            "[Unit]", f"Description=Finish the interrupted community upgrade ({self.id})",
            "Wants=network-online.target", "After=network-online.target docker.service",
            "StartLimitIntervalSec=0", "",
            "[Service]", "Type=simple", f"ExecStart={shlex.join([*self.command, '--continue'])}",
            "Restart=on-failure", "RestartSec=60", "RestartPreventExitStatus=1", "SuccessExitStatus=4", "",
            "[Install]", "WantedBy=multi-user.target", ""]), 0o644)
        self.systemctl("daemon-reload")
        self.systemctl("enable", unit)
        self.sync_enablement()

    def inside_boot_unit(self):
        try:
            return self.boot_unit() in Path("/proc/self/cgroup").read_text(errors="replace")
        except OSError:
            return False

    def retire_boot_unit(self):
        """End a superseded release's waiting boot process and clear its failure count.
        Never stop this process's own running boot unit."""
        if self.continuing or self.inside_boot_unit():
            return
        unit = self.boot_unit()
        for action, reason in (("stop", "boot_unit_not_stopped"), ("reset-failed", "boot_unit_not_reset")):
            res = self.run(["/usr/bin/systemctl", action, unit], check=False)
            require(res.returncode == 0, reason, 5, unit=unit, exit=res.returncode)
        (RUN / f"community-upgrade-{self.id}.failures").unlink(missing_ok=True)

    def disarm(self):
        """Never stops the unit, because this process can be that unit."""
        unit = self.boot_unit()
        if os.path.lexists(SYSTEM / unit) or os.path.lexists(WANTS / unit):
            self.run(["/usr/bin/systemctl", "disable", unit], check=False)
            for path in (WANTS / unit, SYSTEM / unit):
                path.unlink(missing_ok=True)
            self.sync_enablement()
            sync_dir(SYSTEM)
            self.systemctl("daemon-reload")
