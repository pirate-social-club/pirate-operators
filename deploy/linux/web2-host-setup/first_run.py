"""Unprivileged, reversible first step. The verified bootstrap has already
run the pinned shipment receiver. No release code or image runs in the browser.
"""
from contextlib import contextmanager
import fcntl
import hashlib
from http.server import BaseHTTPRequestHandler
import ipaddress
import json
import os
from pathlib import Path
import re
import resource
import secrets
import signal
from socketserver import TCPServer
import stat
import tempfile
import time

from web2_host_setup_attended import ATTENDED
from web2_host_setup_base import require, sha256, Stop
from web2_host_setup_choices import FEATURES, LABEL, closed, pinned
from web2_host_setup_space import shipment_index, staged_file

GROUPS = Path("/sys/fs/cgroup/system.slice")
ROOT_UID = 0
PORT = 8789
BUSY = "private_setup_port_busy"
LIFETIME = 30 * 60
UNSAFE = "private_setup_ownership_unverified"
INVALID = "private_setup_invalid"
CLI = "web2-host-setup-cli.py"


def unique(pairs):
    require(len(dict(pairs)) == len(pairs), INVALID)
    return dict(pairs)


def release(directory, pin, service):
    require(len(service) <= 1024, INVALID)
    inbox = Path(directory)
    files = {p.name: p.lstat() for p in inbox.iterdir()}
    index = shipment_index(staged_file(inbox, files, "shipment.json", pinned(pin)))
    name = "bootstrap-body.json"
    body = json.loads(staged_file(inbox, files, name, index["files"][name]["sha256"]))
    require(body["files"]["source/deploy/linux/" + CLI] == sha256(Path(__file__).parent.parent / CLI)
            and re.fullmatch("[0-9a-f]{40}", body["sourceHead"])
            and re.fullmatch(r"https://[A-Za-z0-9.-]+(:[0-9]+)?/install/v1/" + body["sourceHead"], service), INVALID)
    return body, index, files


def validate(draft):
    closed(draft, ("hostname", "serverIpv4", "features", "comments"))
    name, ip, features = draft["hostname"], draft["serverIpv4"], draft["features"]
    require(type(name) is str and len(name) <= 200 and re.fullmatch(rf"{LABEL}(?:\.{LABEL})+", name)
            and not name.split(".")[-1].isdigit() and type(ip) is str and str(ipaddress.IPv4Address(ip)) == ip
            and type(features) is list and all(f in FEATURES for f in features) and len(set(features)) == len(features)
            and ("dance" in features or not {"study", "karaoke"} & set(features))
            and type(draft["comments"]) is bool, INVALID)
    return draft


def read(path, owner):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        s = os.fstat(stream.fileno())
        require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and s.st_uid == owner
                and not s.st_mode & (0o022 if owner == ROOT_UID else 0o077) and s.st_size <= 4096, UNSAFE)
        return json.loads(stream.read(4097), object_pairs_hook=unique)


def write(path, row):
    fd, temp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "w") as out:
            json.dump(row, out)
            out.flush()
            os.fsync(fd)
        os.replace(temp, path)
        with closing_directory(path.parent) as folder:
            os.fsync(folder)
    finally:
        Path(temp).unlink(missing_ok=True)


@contextmanager
def closing_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        yield fd
    finally:
        os.close(fd)


def tcp():
    for name in ("tcp", "tcp6"):
        table = Path("/proc/net") / name
        if name == "tcp6" and not table.exists():
            continue
        for line in table.read_text().splitlines()[1:]:
            fields = line.split()
            if fields[3] == "0A":
                yield int(fields[1].split(":")[1], 16), int(fields[9]), fields[1], int(fields[7])


def listeners():
    return sorted((port, inode) for port, inode, _, _ in tcp() if port in (80, 443))


def descriptors(pid):
    for fd in Path(f"/proc/{pid}/fd").iterdir():
        try:
            yield os.readlink(fd)
        except FileNotFoundError:
            pass


def check_unit(unit, sockets):
    # As in community-open, require the actual descriptors in the host unit.
    # An ordinary account may be unable to see them. Never guess in that case.
    pids = (GROUPS / unit / "cgroup.procs").read_text().split()
    held = {link for pid in pids for link in descriptors(pid)}
    require(all(inode > 0 and f"socket:[{inode}]" in held for _, inode in sockets)
            and sockets == listeners(), UNSAFE)


def evidence(host, state):
    sockets = listeners()
    try:
        host.setup.lstat()
    except FileNotFoundError:
        require(not sockets, UNSAFE)
        return [], "draft"
    # Once a host record exists the SSH user's draft alone proves nothing.
    # Only accept a read-only projection published by the host under the lock.
    require(state and state["draft"], UNSAFE)
    site = state["draft"]["hostname"].replace(".", "-")
    folder = host.setup / site
    for path in (host.setup, folder):
        info = path.lstat()
        require(path.resolve() == path and stat.S_ISDIR(info.st_mode) and info.st_uid == ROOT_UID
                and not info.st_mode & 0o022, UNSAFE)
    require(list(host.setup.iterdir()) == [folder], UNSAFE)
    proof = read(folder / "private-setup.json", ROOT_UID)
    unit, stage = proof.pop("unit"), proof.pop("stage")
    require(proof == state and type(proof["uid"]) is int and validate(proof["draft"])
            and unit in (ATTENDED, f"pirate-web2-{site}.service") and stage in ("pending", "wizard"), UNSAFE)
    if sockets:
        check_unit(unit, sockets)
    return [dict(port=p, inode=i) for p, i in sockets], stage


@contextmanager
def draft_lock(home, uid, pin, service):
    with closing_directory(home) as fd:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        info = os.fstat(fd)
        require(info.st_uid == uid and stat.S_IMODE(info.st_mode) == 0o700 and home.resolve() == home, UNSAFE)
        try:
            state = read(home / "draft.json", uid)
        except FileNotFoundError:
            state = None
        else:
            closed(state, ("installationId", "shipmentSha256", "uid", "service", "draft"))
            require(state["shipmentSha256"] == pin and state["service"] == service
                    and type(state["uid"]) is int and state["uid"] == uid
                    and re.fullmatch("[0-9a-f]{32}", state["installationId"]), UNSAFE)
            if state["draft"] is not None:
                validate(state["draft"])
        yield state


@contextmanager
def locked(home, host, pin, service):
    with draft_lock(home, os.getuid(), pin, service) as state:
        sockets, stage = evidence(host, state)
        yield state, sockets, stage


PAGE = """<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Community setup</title><style>
:root{color-scheme:dark;font:16px/1.5 system-ui;background:#101010;color:#eee}
main{max-width:30rem;margin:6vh auto;padding:1rem}p{color:#bbb}label{display:block;margin:.5rem 0}
input:not([type=checkbox]),select,button{display:block;padding:.65rem;font:inherit;border-radius:.5rem;
border:1px solid #666;width:100%;box-sizing:border-box;margin:.3rem 0 1rem}button{background:#245be9;color:white}
fieldset{border:1px solid #555;border-radius:.5rem}fieldset label{display:inline-block;margin-right:1em}
</style><main><h1>Community setup</h1><p id="note" role="status">Open the private link from your SSH terminal.</p>
<form hidden autocomplete="off"><label>Website hostname<input name="hostname" required placeholder="community.example"></label>
<label>Public IPv4 address<input name="serverIpv4" required inputmode="decimal"></label>
<label>Allow comments? This becomes permanent at installation.
<select required name="comments"><option value="">Choose…</option><option value="yes">Yes</option><option value="no">No</option></select></label>
<fieldset><legend>Optional features</legend>OPTIONS</fieldset>
<p>Study and Karaoke require Dance.</p><button>Save draft</button></form>
<p>Saving a draft does not install anything. After address checks and your approval in the terminal,
the setup Wizard will guide you through launch. Never enter a server password here.</p></main>
<script>
const form=document.forms[0], note=document.querySelector('#note'), key='pirate-setup'
const code=location.hash.slice(1)
history.replaceState(null,'','/')
async function send(path,body) {
  try {
    const response=await fetch(path,{method:'POST',credentials:'omit',redirect:'error',body:JSON.stringify(body),
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+(sessionStorage.getItem(key)||'')}})
    if(response.status===400){note.textContent='Check the hostname, IPv4 address and feature requirements.'; return}
    if(!response.ok) throw Error()
    const {draft,token,readOnly,stage}=await response.json()
    if(token) sessionStorage.setItem(key,token)
    if(draft){
      form.hostname.value=draft.hostname
      form.serverIpv4.value=draft.serverIpv4
      form.comments.value=draft.comments?'yes':'no'
      for(const box of form.querySelectorAll('input[type=checkbox]')) box.checked=draft.features.includes(box.value)
    }
    for(const control of form.elements) control.disabled=readOnly
    form.querySelector('button').hidden=readOnly
    form.hidden=false
    note.textContent=stage==='pending'?'A host operation is pending. You can review the draft here.':
      stage==='wizard'?'Continue in the setup Wizard with its private link. This page cannot issue it.':
      readOnly?'Read only. Reconnect when the shared service is available.':
      draft?'Draft saved. You can change it here. Host approval is unavailable.':'Choose a web address. You can edit this draft before approval.'
  } catch {
    form.hidden=true
    note.textContent='Reconnect over SSH and reload, or open a fresh private link if the session ended.'
  }
}
if(/^[A-Za-z0-9_-]{43}$/.test(code)) send('/pair',{code})
else if(sessionStorage.getItem(key)) send('/session',{})
form.onsubmit=e=>{
  e.preventDefault()
  send('/draft',{hostname:form.hostname.value.trim().toLowerCase(),serverIpv4:form.serverIpv4.value.trim(),
    comments:form.comments.value==='yes',features:new FormData(form).getAll('features')})
}
</script></html>""".replace("OPTIONS", "".join(
    f'<label><input type="checkbox" name="features" value="{f}"> {f.title()}</label>' for f in FEATURES)).encode()

class Browser(BaseHTTPRequestHandler):
    timeout = 5

    def log_message(self, *args):
        pass

    def reply(self, status, data=b""):
        self.send_response(status)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Content-Type", ("text/html" if data is PAGE else "application/json") + "; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; form-action 'none'; "
                         "base-uri 'none'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'")
        self.end_headers()
        self.wfile.write(data)

    def local(self):
        host = f"localhost:{PORT}"
        origin = self.headers.get_all("Origin")
        return (self.headers.get_all("Host") == [host]
                and (origin == ["http://" + host] or (origin is None and self.command == "GET"))
                and self.headers.get_all("Sec-Fetch-Site") in (None, ["none"], ["same-origin"]))

    def do_GET(self):
        if self.local() and self.path == "/":
            return self.reply(200, PAGE)
        self.reply(403)

    def do_POST(self):
        if not self.local() or self.path not in ("/pair", "/session", "/draft"):
            return self.reply(403)
        try:
            length, = self.headers.get_all("Content-Length", [])
            if ("Transfer-Encoding" in self.headers or not 0 < int(length) <= 2048
                    or self.headers.get_all("Content-Type") != ["application/json"]):
                return self.reply(400)
            raw = self.rfile.read(int(length))
            if len(raw) != int(length):
                return self.reply(400)
            body = json.loads(raw, object_pairs_hook=unique)
            if self.path == "/draft":
                validate(body)
        except (ValueError, Stop, RecursionError):
            return self.reply(400)
        server = self.server
        try:
            with locked(*server.context) as (state, _, stage):
                require(state and state["installationId"] == server.identity, UNSAFE)
                result = {}
                if self.path == "/pair":
                    code = closed(body, ("code",))["code"]
                    require(type(code) is str and re.fullmatch("[A-Za-z0-9_-]{43}", code), INVALID)
                    link = read(server.link, os.getuid())
                    require(link["pid"] == os.getpid() and time.monotonic() < link["expiry"]
                            and secrets.compare_digest(link["digest"], hashlib.sha256(code.encode()).hexdigest()), INVALID)
                    write(server.link, dict(link, digest=""))
                    server.inspect = link["inspect"]
                    server.token = result["token"] = secrets.token_urlsafe(32)
                else:
                    require(server.token and self.headers.get_all("Authorization") == ["Bearer " + server.token], INVALID)
                if self.path == "/draft":
                    require(not server.inspect and stage == "draft", UNSAFE)
                    state["draft"] = body
                    write(server.link.parent / "draft.json", state)
                result.update(draft=state["draft"], readOnly=server.inspect or stage != "draft", stage=stage)
        except (OSError, Stop, KeyError, TypeError, ValueError):
            return self.reply(403)
        self.reply(200, json.dumps(result).encode())


class Listener(TCPServer):
    allow_reuse_address = True
    token = None
    timeout = 0.25

    def handle_error(self, *args):
        pass


def detach(server):
    pid = os.fork()
    if pid:
        return pid
    try:
        os.setsid()
        os.chdir("/")
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        for name in os.listdir("/proc/self/fd"):
            fd = int(name)
            if fd != server.fileno():
                try:
                    os.close(fd)
                except OSError:
                    pass
        for _ in range(3):
            os.open(os.devnull, os.O_RDWR)
        signal.alarm(LIFETIME)
        while server.link.parent.is_dir():
            server.handle_request()
    finally:
        os._exit(0)


def serve(context, state, inspect, fresh):
    identity, link = state["installationId"], context[0] / "pair.json"
    try:
        server = Listener(("127.0.0.1", PORT), Browser)
    except OSError:
        require(not fresh and link.is_file(), BUSY)
        prior = read(link, os.getuid())
        pid = prior["pid"]
        require(prior["installationId"] == identity and type(pid) is int and pid > 1, BUSY)
    else:
        with server:
            server.context, server.link, server.identity = context, link, identity
            rows = [row for row in tcp() if row[0] == PORT]
            require(len(rows) == 1 and rows[0][1] == os.fstat(server.fileno()).st_ino, BUSY)
            if fresh:
                write(link.parent / "draft.json", state)
            prior = None
            pid = detach(server)
    # The bootstrap checks loopback too. Only rotate a link for our own socket.
    rows = [row for row in tcp() if row[0] == PORT]
    require(len(rows) == 1 and rows[0][2].startswith("0100007F:") and rows[0][3] == os.getuid(), BUSY)
    inode = rows[0][1]
    require((not prior or prior["inode"] == inode) and f"socket:[{inode}]" in descriptors(pid), BUSY)
    code = secrets.token_urlsafe(32)
    write(link, dict(pid=pid, inode=inode, installationId=identity, inspect=inspect, expiry=time.monotonic()+300,
                     digest=hashlib.sha256(code.encode()).hexdigest()))
    print(f"http://localhost:{PORT}/#{code}", flush=True)


def private_setup(args, host):
    try:
        return launch(args, host)
    except Stop as error:
        raise Stop(error.report["error"]) from None
    except (AttributeError, KeyError, ValueError, TypeError, OSError, RecursionError):
        raise Stop(UNSAFE)


def launch(args, host):
    require(os.getuid() == os.geteuid() != 0 and os.getgid() == os.getegid() != 0, "non_root_required")
    require(len(args) in (4, 6) and args[0] in ("--private-setup", "--private-setup-status"), INVALID)
    action, directory, pin, service, *mode = args
    status = action == "--private-setup-status"
    require(not mode or (not status and mode[0] in ("--resume", "--inspect")), INVALID)
    release(directory, pin, service)
    home = Path.home() / ".pirate-private-setup"
    context = home, host, pin, service
    import web2_host_setup_local as local
    if (status or mode) and os.path.lexists(local.CHANNEL):
        with draft_lock(home, os.getuid(), pin, service) as state:
            require(state and state["draft"] and (status or mode[1] == state["installationId"]), UNSAFE)
            answer = local.request(action if status else mode[0], pin, state["installationId"])
            if status:
                require(json.loads(answer)["installationId"] == state["installationId"], UNSAFE)
            print(answer, flush=True)
            return 0
    if mode and not os.path.lexists(host.setup):
        import web2_host_setup_first_run as launcher
        local.draft(launcher, context, os.getuid(), *mode)
        return 0
    if status and not os.path.lexists(home):
        evidence(host, None)
        print(json.dumps(dict(state="new")))
        return 0
    if not status and not mode:
        home.mkdir(mode=0o700, exist_ok=True)
    with locked(*context) as (state, sockets, _):
        if status:
            print(json.dumps(dict(state="resume", installationId=state["installationId"], uid=os.getuid(),
                                  shipmentSha256=pin, listeners=sockets) if state else dict(state="new")))
            return 0
        if mode:
            require(state and mode[1] == state["installationId"], UNSAFE)
        else:
            require(state is None, UNSAFE)
            state = dict(installationId=secrets.token_hex(16), uid=os.getuid(), shipmentSha256=pin, service=service, draft=None)
        serve(context, state, mode[:1] == ["--inspect"], not mode)
    return 0
