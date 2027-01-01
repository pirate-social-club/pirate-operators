"""Local reconnect adapters for the already verified launcher and host helper."""
from contextlib import contextmanager
import fcntl
import http.client
import json
import os
import re
import socket
import struct

from web2_host_setup_base import require
from web2_host_setup_choices import choice_object


def draft(launcher, context, uid, mode, installation):
    """Unprivileged only. Reuse the launcher's lock and listener without creating a draft."""
    with launcher.locked(*context) as (state, sockets, stage):
        require(state and stage == "draft" and not sockets and type(uid) is int and uid > 0
                and state["uid"] == uid and state["shipmentSha256"] == context[2]
                and re.fullmatch("[a-f0-9]{32}", state["installationId"]), "private_setup_ownership_unverified")
        if mode is None:
            return dict(state="resume", uid=uid, shipmentSha256=context[2],
                        installationId=state["installationId"], listeners=[])
        require(mode in ("--resume", "--inspect") and installation == state["installationId"],
                "pending_operation_conflict")
        launcher.serve(context, state, mode == "--inspect", False)


def owner_reply(port):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
    try:
        connection.request("POST", "/owner-link")
        reply = connection.getresponse()
        body = reply.read(1025)
        require(reply.status == 200 and len(body) <= 1024, "owner_link_refused")
        return json.loads(body, object_pairs_hook=choice_object)
    finally:
        connection.close()


@contextmanager
def owner_request(program, request, send=owner_reply):
    """Use the pinned community-open module's root directories, lock and atomic
    writer. Only the digest goes to acceptOwnerLink, never the pairing code."""
    site = request["installationId"]
    require(re.fullmatch("[a-z0-9][a-z0-9-]{0,99}", site), "site_invalid")
    folder = program.RUN / site
    program.own(program.RUN)
    program.own(folder)
    fd = os.open(folder / "lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        path = folder / "request.json"
        program.write(path, json.dumps(request), 0o640, 1000)
        try:
            answer = send(8789)
        finally:
            path.unlink()
        yield answer
    finally:
        os.close(fd)


# The host chooses the bound installation. A reconnect cannot specify a path,
# unit, privilege, approval, command, or a different user's installation.
CHANNEL = "/run/pirate-web2-setup/reopen.sock"
STATUS = "--private-setup-status"


def peer_uid(channel):
    require(channel.family == socket.AF_UNIX and channel.type == socket.SOCK_SEQPACKET, "invalid_channel")
    return struct.unpack("3i", channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[1]


def request(mode, pin, installation):
    """Unprivileged half. No network fallback or invocation of sudo."""
    with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as channel:
        channel.settimeout(90)
        channel.connect(CHANNEL)
        require(peer_uid(channel) == 0, "invalid_channel")
        channel.sendall(json.dumps([mode, pin, installation]).encode())
        data = channel.recv(4097)
        require(0 < len(data) <= 4096, "pending_operation_conflict")
        answer = json.loads(data, object_pairs_hook=choice_object)
        if mode == STATUS:
            require(answer["state"] == "resume" and answer["shipmentSha256"] == pin
                    and answer["installationId"] == installation and answer["uid"] == os.getuid(), "private_setup_ownership_unverified")
            return json.dumps(answer)
        require(type(answer) is str and re.fullmatch(r"http://localhost:8789/#[A-Za-z0-9_-]{43}", answer),
                "pending_operation_conflict")
        return answer


def handle(channel, setup, host, reopen):
    """One accepted connection from the installer's protected local socket.
    The supervisor closes the channel on every exit and logs no payloads."""
    uid = peer_uid(channel)
    channel.settimeout(10)
    data = channel.recv(513)
    require(0 < len(data) <= 512, "invalid_channel")
    payload = json.loads(data)
    require(type(payload) is list and len(payload) == 3 and all(type(item) is str for item in payload), "invalid_channel")
    mode, pin, installation = payload
    require(mode in (STATUS, "--resume", "--inspect")
            and re.fullmatch("[a-f0-9]{64}", pin) and re.fullmatch("[a-f0-9]{32}", installation), "invalid_channel")
    # Bind status to the caller's draft too. No enumeration of sites by UID.
    caller = dict(uid=uid, shipmentSha256=pin, installationId=installation)
    result = reopen(setup, host, caller, mode)
    channel.sendall(json.dumps(result).encode())
