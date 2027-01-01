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
import shlex
import signal
from socketserver import TCPServer
import stat
import tempfile
import time

from web2_host_setup_attended import ATTENDED
from web2_host_setup_base import require, sha256, Stop
from web2_host_setup_choices import FEATURES, LABEL, MAX_HOSTNAME_LENGTH, closed, pinned
from web2_host_setup_space import shipment_index, staged_file

GROUPS = Path("/sys/fs/cgroup/system.slice")
ROOT_UID = 0
PORT = 8789
BUSY = "private_setup_port_busy"
LIFETIME = 30 * 60
UNSAFE = "private_setup_ownership_unverified"
INVALID = "private_setup_invalid"
CLI = "web2-host-setup-cli.py"
# Supported choices for the first ordinary-domain songs-only shared install.
# Comments, Live, Dance, Study, Karaoke, and Rewards are not supplied by the
# current shared service profile; keep full FEATURES in choices.py for other modes.
FIRST_INSTALL_FEATURES = ("telegram",)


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


def validate_saved(draft):
    """Validate an already-saved draft without silently altering any stored choices."""
    closed(draft, ("hostname", "serverIpv4", "features", "comments"))
    name, ip, features = draft["hostname"], draft["serverIpv4"], draft["features"]
    require(type(name) is str and len(name) <= MAX_HOSTNAME_LENGTH and re.fullmatch(rf"{LABEL}(?:\.{LABEL})+", name)
            and not name.split(".")[-1].isdigit() and type(ip) is str and str(ipaddress.IPv4Address(ip)) == ip
            and type(features) is list and all(f in FEATURES for f in features) and len(set(features)) == len(features)
            and ("dance" in features or not {"study", "karaoke"} & set(features))
            and type(draft["comments"]) is bool, INVALID)
    return draft


def validate(draft):
    """Validate new first-install draft choices against what the shared service supplies."""
    validate_saved(draft)
    require(draft["comments"] is False and all(f in FIRST_INSTALL_FEATURES for f in draft["features"]), INVALID)
    return draft


def validate_login(body):
    closed(body, ("requestSha256", "controller", "issuedAt", "expiresAt", "signature"))
    req_sha, ctrl, issued, expires, sig = (
        body["requestSha256"], body["controller"], body["issuedAt"], body["expiresAt"], body["signature"]
    )
    require(type(req_sha) is str and re.fullmatch("[0-9a-f]{64}", req_sha)
            and type(ctrl) is str and re.fullmatch("0x(?!0{40})[0-9a-f]{40}", ctrl)
            and type(issued) is int and type(expires) is int and issued > 0
            and issued < expires <= issued + 300
            and type(sig) is str and re.fullmatch("0x[0-9a-fA-F]{2,4096}", sig), INVALID)
    return body


def validate_logout(body):
    if set(body) == {"requestSha256"}:
        require(type(body["requestSha256"]) is str and re.fullmatch("[0-9a-f]{64}", body["requestSha256"]), INVALID)
        return body
    closed(body, ("requestSha256", "controller", "issuedAt", "signature"))
    require(type(body["requestSha256"]) is str and re.fullmatch("[0-9a-f]{64}", body["requestSha256"])
            and type(body["controller"]) is str and re.fullmatch("0x(?!0{40})[0-9a-f]{40}", body["controller"])
            and type(body["issuedAt"]) is int and body["issuedAt"] > 0
            and type(body["signature"]) is str and re.fullmatch("0x[0-9a-fA-F]{2,4096}", body["signature"]), INVALID)
    return body


def challenge_view(host, state):
    """Read-only, non-authoritative challenge status published by the root host driver."""
    if not state or not state.get("draft"):
        return None
    site = state["draft"]["hostname"].replace(".", "-")
    path = Path(host.library) / "site-challenge" / site / "public-challenge.json"
    try:
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
            info = os.fstat(stream.fileno())
            if not (stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == ROOT_UID
                    and not info.st_mode & 0o022 and info.st_size <= 8192):
                return None
            view = json.loads(stream.read(8193), object_pairs_hook=unique)
    except (OSError, ValueError, Stop, RecursionError):
        return None
    if (not isinstance(view, dict) or view.get("schema") != "pirate.web2-site-challenge-view/1"
            or not isinstance(view.get("request"), dict)
            or view["request"].get("draft") != state["draft"]
            or view["request"].get("installationId") != state["installationId"]):
        return None
    return view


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
    require(proof == state and type(proof["uid"]) is int and validate_saved(proof["draft"])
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
                validate_saved(state["draft"])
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
<p id="scope-note">First install sets up a songs-only community on your own domain (with optional Telegram bot). Comments, Live, Dance, Study, Karaoke, and Rewards are not available on this shared service and stay off for this install.</p>
<label>Comments<select name="comments" disabled><option value="no" selected>Off (songs-only first install)</option></select></label>
<fieldset><legend>Optional features</legend>OPTIONS</fieldset>
<button>Save draft</button></form>
<section id="verify" hidden><h2>Verify your domain</h2><p id="verify-note"></p>
<div id="dns-box" hidden><p>Add these DNS records at your registrar:</p><pre id="dns-text"></pre></div>
<button id="signin" type="button" hidden>Sign in with wallet</button>
<button id="signout" type="button" hidden>Sign out</button></section>
<section id="handoff" hidden><h2>Continue in your SSH terminal</h2>
<p>Run this trusted command in your SSH terminal to verify your domain and approve installation:</p>
<pre id="handoff-cmd"></pre></section>
<p>Saving a draft does not install anything. After address checks and your approval in the terminal,
the setup Wizard will guide you through launch. Never enter a server password here.</p></main>
<script>
const form=document.forms[0], note=document.querySelector('#note'), key='pirate-setup'
const verify=document.querySelector('#verify'), verifyNote=document.querySelector('#verify-note')
const dnsBox=document.querySelector('#dns-box'), dnsText=document.querySelector('#dns-text')
const signinBtn=document.querySelector('#signin'), signoutBtn=document.querySelector('#signout')
const handoff=document.querySelector('#handoff'), handoffCmd=document.querySelector('#handoff-cmd')
let currentChallenge=null
const code=location.hash.slice(1)
history.replaceState(null,'','/')
function keccak256Hex(ascii){
  const M=0xffffffffffffffffn,R=[[0,36,3,41,18],[1,44,10,45,2],[62,6,43,15,61],[28,55,25,21,56],[27,20,39,8,14]]
  const C=[0x1n,0x8082n,0x800000000000808an,0x8000000080008000n,0x808bn,0x80000001n,0x8000000080008081n,0x8000000000008009n,
    0x8an,0x88n,0x80008009n,0x8000000an,0x8000808bn,0x800000000000008bn,0x8000000000008089n,0x8000000000008003n,
    0x8000000000008002n,0x8000000000000080n,0x800an,0x800000008000000an,0x8000000080008081n,0x8000000000008080n,0x80000001n,0x8000000080008008n]
  const rot=(v,n)=>((v<<BigInt(n))|(v>>BigInt(64-n)))&M
  const b=new Uint8Array(136); for(let i=0;i<ascii.length;i++) b[i]=ascii.charCodeAt(i)
  b[ascii.length]=0x01; b[135]|=0x80
  const s=Array.from({length:25},()=>0n)
  for(let i=0;i<17;i++){let v=0n;for(let j=0;j<8;j++)v|=BigInt(b[i*8+j])<<BigInt(8*j);s[i]=v}
  for(let r=0;r<24;r++){
    const c=Array.from({length:5},(_,x)=>s[x]^s[x+5]^s[x+10]^s[x+15]^s[x+20])
    const d=Array.from({length:5},(_,x)=>c[(x+4)%5]^rot(c[(x+1)%5],1))
    for(let i=0;i<25;i++) s[i]^=d[i%5]
    const t=Array(25)
    for(let x=0;x<5;x++)for(let y=0;y<5;y++) t[y+5*((2*x+3*y)%5)]=rot(s[x+5*y],R[x][y])
    for(let x=0;x<5;x++)for(let y=0;y<5;y++) s[x+5*y]=t[x+5*y]^((~t[(x+1)%5+5*y]&M)&t[(x+2)%5+5*y])
    s[0]^=C[r]
  }
  let out=''
  for(let i=0;i<4;i++)for(let j=0;j<8;j++) out+=Number((s[i]>>BigInt(8*j))&0xffn).toString(16).padStart(2,'0')
  return out
}
function checksumAddress(raw){
  const s=String(raw)
  if(!/^0x[0-9a-fA-F]{40}$/.test(s)||/^0x0{40}$/.test(s)) throw Error('invalid address')
  const hex=s.slice(2).toLowerCase(), h=keccak256Hex(hex)
  let out='0x'
  for(let i=0;i<40;i++) out+=parseInt(h[i],16)>=8?hex[i].toUpperCase():hex[i]
  return out
}
function signInMessage(origin,address,nonce,issuedAtMs,chainId=6343){
  const url=new URL(origin), issued=new Date(issuedAtMs).toISOString(), expires=new Date(issuedAtMs+300000).toISOString()
  return url.host+' wants you to sign in with your Ethereum account:\\n'+checksumAddress(address)+'\\n\\n'+
    'Sign in to this community. This does not join, create a creator wallet or authorize spending.\\n\\n'+
    'URI: '+origin+'\\nVersion: 1\\nChain ID: '+chainId+'\\nNonce: '+nonce+'\\nIssued At: '+issued+'\\nExpiration Time: '+expires
}
function renderChallenge(challenge,loginSubmitted,stage,inspectOnly){
  currentChallenge=challenge||null
  if(!challenge||(stage!=='draft'&&stage!=='pending')||inspectOnly){verify.hidden=true;return}
  verify.hidden=false
  if(challenge.dns){
    dnsBox.hidden=false
    dnsText.textContent='A    '+challenge.request.draft.hostname+' -> '+challenge.dns.ipv4+'\\nTXT  '+challenge.dns.name+' -> '+challenge.dns.value
  } else { dnsBox.hidden=true; dnsText.textContent='' }
  signinBtn.hidden=false
  signoutBtn.hidden=!loginSubmitted&&!challenge.controller
  verifyNote.textContent=challenge.expired?'Your login expired while DNS, HTTPS, or server preparation was running. Sign in again to resume without changing your DNS record.':
    challenge.status==='awaiting_dns'?'DNS instructions are ready. Add the records above, then continue in your SSH terminal.':
    loginSubmitted?'Wallet sign-in saved. Continue in your SSH terminal to verify DNS and HTTPS.':
    'Sign in with the controller wallet to get your DNS verification record.'
}
async function send(path,body) {
  try {
    const response=await fetch(path,{method:'POST',credentials:'omit',redirect:'error',body:JSON.stringify(body),
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+(sessionStorage.getItem(key)||'')}})
    if(response.status===400){note.textContent='Check the hostname (54 chars max), IPv4 address, and supported songs-only choices.'; return}
    if(!response.ok) throw Error()
    const {draft,token,readOnly,inspectOnly,stage,challenge,loginSubmitted,handoffCommand}=await response.json()
    if(token) sessionStorage.setItem(key,token)
    if(draft){
      form.hostname.value=draft.hostname
      form.serverIpv4.value=draft.serverIpv4
      form.comments.value='no'
      for(const box of form.querySelectorAll('input[type=checkbox]')) box.checked=draft.features.includes(box.value)
    }
    for(const control of form.elements) control.disabled=readOnly||control.name==='comments'
    form.querySelector('button').hidden=readOnly
    form.hidden=false
    renderChallenge(challenge,loginSubmitted,stage,Boolean(inspectOnly))
    if(draft&&handoffCommand&&stage==='draft'&&!readOnly){handoff.hidden=false;handoffCmd.textContent=handoffCommand}
    else{handoff.hidden=true;handoffCmd.textContent=''}
    note.textContent=stage==='pending'&&(challenge&&challenge.expired)?'Your login expired while setup prepared this server. Sign in again below without changing your DNS record, then resume in your SSH terminal.':
      stage==='pending'?'Site confirmed in the terminal. Setup is preparing your server for the Wizard.':
      stage==='wizard'?'Continue in the setup Wizard with its private link. This page cannot issue it.':
      readOnly?'Read only. Reconnect when the shared service is available.':
      challenge?'Draft saved. Complete wallet sign-in and DNS verification below, then run the SSH terminal command.':
      draft?'Draft saved. Run the SSH terminal command below to start domain verification and sign in.':'Choose a web address. You can edit this draft before approval.'
  } catch {
    form.hidden=true; verify.hidden=true; handoff.hidden=true
    note.textContent='Reconnect over SSH and reload, or open a fresh private link if the session ended.'
  }
}
signinBtn.onclick=async()=>{
  if(!currentChallenge||!window.ethereum){verifyNote.textContent='Open this page in a browser with a wallet to sign in.';return}
  try{
    const [raw]=await window.ethereum.request({method:'eth_requestAccounts'})
    const controller=String(raw).toLowerCase()
    const issuedAt=Math.floor(Date.now()/1000)
    const msg=signInMessage(currentChallenge.request.origin,String(raw),currentChallenge.request.nonce,issuedAt*1000,currentChallenge.request.chainId)
    const signature=await window.ethereum.request({method:'personal_sign',params:[msg,String(raw)]})
    await send('/login',{requestSha256:currentChallenge.requestSha256,controller,issuedAt,expiresAt:issuedAt+300,signature})
  }catch{verifyNote.textContent='Wallet sign-in did not finish. Try again.'}
}
signoutBtn.onclick=async()=>{
  if(!currentChallenge) return
  if(window.ethereum){
    try{
      const [raw]=await window.ethereum.request({method:'eth_requestAccounts'})
      const controller=String(raw).toLowerCase()
      const issuedAt=Math.floor(Date.now()/1000)
      const msg=signInMessage(currentChallenge.request.origin,String(raw),currentChallenge.requestSha256,issuedAt*1000,currentChallenge.request.chainId)
      const signature=await window.ethereum.request({method:'personal_sign',params:[msg,String(raw)]})
      await send('/logout',{requestSha256:currentChallenge.requestSha256,controller,issuedAt,signature})
      return
    }catch{}
  }
  send('/logout',{requestSha256:currentChallenge.requestSha256})
}
if(/^[A-Za-z0-9_-]{43}$/.test(code)) send('/pair',{code})
else if(sessionStorage.getItem(key)) send('/session',{})
form.onsubmit=e=>{
  e.preventDefault()
  send('/draft',{hostname:form.hostname.value.trim().toLowerCase(),serverIpv4:form.serverIpv4.value.trim(),
    comments:false,features:new FormData(form).getAll('features')})
}
</script></html>""".replace("OPTIONS", "".join(
    f'<label><input type="checkbox" name="features" value="{f}"> {f.title()}</label>' for f in FIRST_INSTALL_FEATURES)).encode()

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
        if not self.local() or self.path not in ("/pair", "/session", "/draft", "/login", "/logout"):
            return self.reply(403)
        try:
            length, = self.headers.get_all("Content-Length", [])
            limit = 4096 if self.path in ("/login", "/logout") else 2048
            if ("Transfer-Encoding" in self.headers or not 0 < int(length) <= limit
                    or self.headers.get_all("Content-Type") != ["application/json"]):
                return self.reply(400)
            raw = self.rfile.read(int(length))
            if len(raw) != int(length):
                return self.reply(400)
            body = json.loads(raw, object_pairs_hook=unique)
            if self.path == "/draft":
                validate(body)
            elif self.path == "/login":
                validate_login(body)
            elif self.path == "/logout":
                validate_logout(body)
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
                home_dir, host = server.context[0], server.context[1]
                login_file, logout_file = home_dir / "login.json", home_dir / "logout.json"
                if self.path == "/draft":
                    require(not server.inspect and stage == "draft", UNSAFE)
                    if state["draft"] != body:
                        login_file.unlink(missing_ok=True)
                        logout_file.unlink(missing_ok=True)
                    state["draft"] = body
                    write(home_dir / "draft.json", state)
                challenge = challenge_view(host, state)
                if self.path == "/login":
                    # Permit login refresh during stage == "pending" ONLY when root published
                    # a matching challenge for the unchanged installation & draft (slow setup).
                    require(not server.inspect and stage in ("draft", "pending") and challenge is not None
                            and challenge.get("requestSha256") == body["requestSha256"], UNSAFE)
                    logout_file.unlink(missing_ok=True)
                    write(login_file, body)
                elif self.path == "/logout":
                    require(not server.inspect and stage == "draft", UNSAFE)
                    login_file.unlink(missing_ok=True)
                    write(logout_file, body)
                login_submitted = False
                if challenge is not None and login_file.is_file():
                    try:
                        saved_login = read(login_file, os.getuid())
                        login_submitted = saved_login.get("requestSha256") == challenge.get("requestSha256")
                    except (OSError, Stop, ValueError):
                        login_submitted = False
                handoff_command = None
                if getattr(server, "inbox", None) is not None and state.get("draft") is not None:
                    cli_path = Path(__file__).resolve().parent.parent / CLI
                    handoff_command = " ".join(shlex.quote(part) for part in (
                        "sudo", "/usr/bin/python3", "-I", "-B", str(cli_path), "--private-site",
                        str(home_dir), str(os.getuid()), state["installationId"],
                        str(server.inbox), state["shipmentSha256"], state["service"],
                    ))
                result.update(draft=state["draft"], readOnly=server.inspect or stage != "draft",
                              inspectOnly=bool(server.inspect),
                              stage=stage, challenge=challenge, loginSubmitted=login_submitted,
                              handoffCommand=handoff_command)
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


def serve(context, state, inspect, fresh, inbox=None):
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
            server.context, server.link, server.identity, server.inbox = context, link, identity, inbox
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
        serve(context, state, mode[:1] == ["--inspect"], not mode, inbox=Path(directory).resolve())
    return 0
