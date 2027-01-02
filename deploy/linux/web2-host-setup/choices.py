"""The operator's choices file, and the provider key that is read once."""
import json
import os
from pathlib import Path
import re
import socket
import stat

from web2_host_setup_base import Stop, require
from web2_host_setup_download import https

FEATURES = ("study", "karaoke", "dance", "live", "rewards", "telegram")
# Unix domain socket paths are capped at 107 bytes; `/var/lib/pirate-web2-keys/<site>/agent/socket/temporary`
# must stay below 104 bytes, which caps the hostname at 54 characters.
MAX_HOSTNAME_LENGTH = 54
KEY_FILE = "recognition-key.json"
KEY_AGAIN = {"recognitionKey": "Every run removes " + KEY_FILE + ", also one that stops. The server removes it too when the last login of the account "
             "that sent it ends, so keep one open. Send the key again, then run setup again."}


def closed(value, required, optional=()):
    require(type(value) is dict and set(required) <= value.keys() <= set(required) | set(optional), "choices_fields_invalid")
    return value


def pinned(value):
    require(type(value) is str and re.fullmatch("[0-9a-f]{64}", value), "choices_sha256_invalid")
    return value


def absolute(value):
    require(type(value) is str and re.fullmatch(r"/[^\x00-\x1f\x7f,]+", value) and os.path.normpath(value) == value,
            "choices_path_invalid")
    return value


def service_user(name):
    require(type(name) is str and re.fullmatch("[a-z_][a-z0-9_-]{0,31}", name) and name != "root", "choices_service_user_invalid")
    return name


LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"


def hns_name(name, hostname=None):
    """Two labels. The last one is never a number, so no program can read an address."""
    return bool(type(name) is str and name != hostname and re.fullmatch(rf"{LABEL}\.(?!0x[0-9a-f]*\Z)(?=[0-9-]*[a-z]){LABEL}", name)
                and not name.endswith(".localhost") and all(part[2:4] != "--" for part in name.split(".")))


def ens_name(name):
    """The service checks the full ENS rules. This stops a typing error early."""
    return bool(type(name) is str and len(name) <= 253 and re.fullmatch(rf"(?:{LABEL}\.)+eth", name))


def choice_object(pairs):
    fields = dict(pairs)
    # A repeated field must not silently replace the selected hostname or mode.
    require(len(fields) == len(pairs), "choices_fields_invalid")
    return fields


def load_choices(path):
    try:
        raw = json.loads(Path(path).read_bytes(), object_pairs_hook=choice_object)
    except (OSError, ValueError):
        raise Stop("choices_unreadable")
    return parse_choices(raw)


def parse_choices(raw):
    c = closed(raw, ("schema", "hostname", "serverIpv4", "shipment", "features"),
               ("communityKey", "shared", "services", "recognition", "drawingSender", "installDocker", "serviceUser", "caddy", "ports",
                "ensMirrorAdmissionFile", "hostnameMode", "hnsHostname", "ensName", "ensKey", "ensRpcUrl", "returning", "reportUrl"))
    require(c["schema"] == "pirate.web2-host-setup/1", "choices_schema_invalid")
    require(type(c["hostname"]) is str and len(c["hostname"]) <= 200
            and re.fullmatch(rf"{LABEL}(?:\.{LABEL})+", c["hostname"]), "choices_hostname_invalid")
    require(len(c["hostname"]) <= MAX_HOSTNAME_LENGTH, "choices_hostname_too_long")
    if "hnsHostname" in c:
        require(hns_name(c["hnsHostname"], c["hostname"]), "choices_hns_hostname_invalid")
    try:
        socket.inet_pton(socket.AF_INET, c["serverIpv4"])
    except (OSError, TypeError):
        raise Stop("choices_server_ipv4_invalid")
    # Choosing this public value first lets contract deployment start at once.
    require("communityKey" not in c or type(c["communityKey"]) is str
            and re.fullmatch("0x(?!0{64})[0-9a-f]{64}", c["communityKey"]), "choices_community_key_invalid")
    ship = closed(c["shipment"], ("sha256",), ("directory", "url"))
    pinned(ship["sha256"])
    require(("directory" in ship) != ("url" in ship), "choices_shipment_source_invalid")
    if "directory" in ship:
        absolute(ship["directory"])
    else:
        https(ship["url"])
    if "shared" in c:
        selected = closed(c["shared"], ("controller", "discussion"))
        require(not {"services", "recognition", "returning"} & c.keys()
                and type(selected["discussion"]) is bool and type(selected["controller"]) is str
                and re.fullmatch("0x(?!0{40})[0-9a-f]{40}", selected["controller"]), "shared_choices_invalid")
    if "services" in c:
        absolute(closed(c["services"], ("file", "sha256"))["file"])
        pinned(c["services"]["sha256"])
    if "recognition" in c:
        for path in closed(c["recognition"], ("binding", "credentials")).values():
            absolute(path)
        # Setup removes this file, so a mistyped path must not name another one.
        require(os.path.basename(c["recognition"]["credentials"]) == KEY_FILE, "choices_recognition_key_name_invalid")
    require(type(c["features"]) is list and all(x in FEATURES for x in c["features"])
            and len(set(c["features"])) == len(c["features"]), "choices_features_invalid")
    if "hostnameMode" in c:
        require(c["hostnameMode"] == "hns-primary" and not {"hnsHostname", "ensMirrorAdmissionFile"} & c.keys(),
                "hns_primary_selection_invalid")
        require(hns_name(c["hostname"]), "choices_hns_hostname_invalid")
    # The Wizard can activate Study and Karaoke only together with Dance.
    require("dance" in c["features"] or not {"study", "karaoke"} & set(c["features"]), "study_and_karaoke_require_dance")
    for flag in ("drawingSender", "installDocker"):
        require(type(c.setdefault(flag, False)) is bool, "choices_flag_invalid")
    require(not c["drawingSender"] or "rewards" in c["features"], "drawing_sender_requires_rewards")
    if "serviceUser" in c:
        service_user(c["serviceUser"])
    if "returning" in c:
        absolute(closed(c["returning"], ("directory", "copySha256"))["directory"])
        pinned(c["returning"]["copySha256"])
    if "caddy" in c:
        absolute(c["caddy"])
    if "ensMirrorAdmissionFile" in c:
        require(len(absolute(c["ensMirrorAdmissionFile"])) <= 1024, "choices_path_invalid")
    if "ensName" in c:
        require(ens_name(c["ensName"]), "choices_ens_name_invalid")
        if "hostnameMode" in c and "returning" not in c:
            require(c["ensName"] != c["hostname"], "choices_ens_name_invalid")
        # Setup makes this admission itself, so a second one could contradict it.
        require("ensMirrorAdmissionFile" not in c, "choices_ens_name_and_admission_file")
    require("ensName" in c or not {"ensKey", "ensRpcUrl"} & c.keys(), "choices_ens_name_missing")
    if "ensKey" in c:
        key = closed(c["ensKey"], ("label", "ipns"))
        require(type(key["label"]) is str and re.fullmatch("[A-Za-z0-9._-]{1,128}", key["label"])
                and type(key["ipns"]) is str and re.fullmatch("k(?:51|2k4)[0-9a-z]{40,80}", key["ipns"]), "choices_ens_key_invalid")
    if "ensRpcUrl" in c:
        https(c["ensRpcUrl"])
    if "reportUrl" in c:
        # The composition checks it as the site does. This stops a typing error early.
        require(type(c["reportUrl"]) is str and len(c["reportUrl"]) <= 2048
                and re.fullmatch(rf"https://(?:{LABEL}\.)+(?=[0-9-]*[a-z]){LABEL}(?::[0-9]{{1,5}})?(?:/[A-Za-z0-9._~/-]*)?", c["reportUrl"]),
                "choices_report_url_invalid")
    ports = {"front": 8789, "inner": 8790, "upstream": 29443, **closed(c.get("ports", {}), (), ("front", "inner", "upstream"))}
    require(all(type(n) is int and 1024 <= n <= 65535 for n in ports.values()) and len(set(ports.values())) == 3,
            "choices_ports_invalid")
    c["ports"] = ports
    return c


def take_key(path, limit=16 * 1024):
    """Read the provider key once and remove its file, whatever happens."""
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return None
    try:
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and not info.st_mode & 0o077 and info.st_size <= limit,
                "recognition_credentials_not_private", **KEY_AGAIN)
        with open(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC), "rb") as f:
            require(os.path.samestat(os.fstat(f.fileno()), info), "recognition_credentials_not_private", **KEY_AGAIN)
            return f.read(limit)
    finally:
        try:
            os.unlink(path)
        except OSError:
            raise Stop("recognition_credentials_not_removed")
