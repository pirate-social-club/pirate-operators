"""Run the unmodified user data against synthetic inputs in the offline named job."""
import configparser
import ctypes
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

HELD = "776b66fb728768e3f69cbcfcfc4a5dcde686cd7ae0fd043f938e280bc0f42320"
DIGEST = "5025d07f32e4925d4cf01ff8257523d80e3e1a551ee079a436c295fa906714d1"
OFFLINE = ("warm", "cold", "coldWallet", "warmRestart", "retryRestart")
TIP = "f" * 64
DATA = Path("var/lib/hns-chain")
STATE = Path("var/lib/hns-bootstrap")
COMMANDS = """uname dpkg getent df systemctl apt-get dpkg-query nft git chown docker sleep""".split()

# Only the utility calls below are simulated. No forwarding to a host command.
STUB = r"""#!/bin/bash
set -eu
tool=${0##*/}
printf '%s\n' "$tool $*" >> /calls
image=sha256:$(printf '1%.0s' {1..64})
if [[ $CASE == wrongTag ]]; then image=sha256:$(printf '3%.0s' {1..64}); fi
id=$(printf '2%.0s' {1..64})
wrong=$(printf '0%.0s' {1..40})
revision=9f013c1cb7f92edf94db69fbd69daf34adf655fb
meta=480a4988a2e04e1e9234dc131ff0bee6f045434b
lock=220d09da205e5e998f8ead7920f3fe951dd867ec
case "$tool $*" in
  "uname -m") if [[ $CASE == arch ]]; then echo aarch64; else echo x86_64; fi ;;
  "dpkg --print-architecture") echo amd64 ;;
  "getent passwd 62000"|"getent group 62000") [[ $CASE == collision ]] ;;
  "df -B1 --output=avail /var/lib")
    if [[ $CASE == space ]]; then echo 119999999999; else echo 130000000000; fi ;;
  "df -h /var/lib/hns-chain") echo 'synthetic disk' ;;
  "systemctl mask --now ssh.socket ssh.service"|"systemctl daemon-reload"|\
  "systemctl enable --now hns-ingress.service"|"systemctl enable --now docker.service") : ;;
  "systemctl is-active --quiet "*)
    shift 2
    for unit in "$@"; do
      case "$unit" in
        docker.service) if [[ $CASE != dockerDown ]]; then exit 0; fi ;;
        hns-ingress.service) if [[ $CASE != filterDown ]]; then exit 0; fi ;;
        *) echo unit >> /unexpected; exit 97 ;;
      esac
    done
    exit 1 ;;
  "apt-get "*' update') [[ $CASE != apt ]] ;;
  "apt-get "*' install -y --no-install-recommends --no-remove nftables git docker.io docker-buildx') : ;;
  "dpkg-query -W") echo simulated ;;
  "nft list chain inet hns_input incoming"|"nft list chain inet hns_input transit")
    if [[ $CASE == firewall || ($CASE == noTransit && $5 == transit) ]]; then exit 1; fi
    cat /var/lib/hns-bootstrap/input.nft ;;
  "git init -q source") mkdir source ;;
  "git -C source -c fetch.fsckObjects=true fetch --no-tags --depth=1 https://github.com/handshake-org/hsd.git $revision") : ;;
  "git -C source rev-parse FETCH_HEAD^{commit}") [[ $CASE == commit ]] && echo "$wrong" || echo "$revision" ;;
  "git -C source rev-parse $revision:package.json") [[ $CASE == meta ]] && echo "$wrong" || echo "$meta" ;;
  "git -C source rev-parse $revision:package-lock.json") [[ $CASE == lock ]] && echo "$wrong" || echo "$lock" ;;
  "git -C source archive $revision -- bin lib package.json package-lock.json") cat /archive.tar ;;
  "git hash-object context/package.json") [[ $CASE == extracted ]] && echo "$wrong" || echo "$meta" ;;
  "git hash-object context/package-lock.json") [[ $CASE == extractedLock ]] && echo "$wrong" || echo "$lock" ;;
  "docker ps -aq"|"docker buildx version"|"chown 62000:62000 /var/lib/hns-chain") : ;;
  "docker build --load --platform linux/amd64 --tag hns-local:bootstrap context") [[ $CASE != build ]] ;;
  "docker build --load --platform linux/amd64 --iidfile image.id --tag hns-local:bootstrap context")
    [[ $CASE != build ]] || exit 1
    if [[ $CASE != missingID ]]; then echo "sha256:$(printf '1%.0s' {1..64})" > image.id; fi ;;
  "docker image inspect --format {{.Id}} hns-local:bootstrap")
    if [[ $CASE == image ]]; then echo invalid; else echo "$image"; fi ;;
  "docker image inspect --format {{.Id}} {{.Os}}/{{.Architecture}} $image")
    if [[ $CASE == platform ]]; then echo "$image linux/arm64"; else echo "$image linux/amd64"; fi ;;
  "docker create "*) echo "$id" ;;
  "docker inspect -f {{.Image}} $id")
    if [[ $CASE == createdID ]]; then echo wrong; else echo "$image"; fi ;;
  "docker start $id")
    if [[ ! -e /var/lib/hns-chain/marker ]]; then echo sentinel > /var/lib/hns-chain/marker; fi ;;
  "docker inspect -f {{.Image}} {{.State.Running}} {{len .HostConfig.PortBindings}} $id")
    if [[ $CASE == identity || ($CASE == identityOnce && ! -e /seen) ]]; then
      echo bad > /seen
      echo "wrong true 0"
    else echo "$image true 0"; fi ;;
  "docker inspect -f service={{.State.Status}} restarts={{.RestartCount}} policy={{.HostConfig.RestartPolicy.Name}} $id")
    stage=first
    if [[ -e /ready ]]; then stage=retry; fi
    if [[ -e /quiet ]]; then stage=quiet; fi
    if [[ -e /armed ]]; then stage=armed; fi
    service=running
    case "$CASE:$stage" in
      restartFirst:first|warmRestart:first|retryRestart:retry|restartQuiet:quiet|restartArmed:armed|cleanup:armed)
        echo 1 > /restarts ;;
      earlyFirst:first|earlyQuiet:quiet) echo unless-stopped > /policy ;;
      lostPolicy:armed) echo no > /policy ;;
      restarting:first) service=restarting ;;
    esac
    line="service=$service restarts=$(cat /restarts) policy=$(cat /policy)"
    echo "$stage $line" >> /observations
    echo "$line" ;;
  "docker exec -i $id node --input-type=module -")
    if [[ $CASE == bare75 ]]; then exit 75; fi
    if [[ $CASE == startup || $CASE == stop ]]; then exit 1; fi
    if [[ $CASE == persistence && $(cat /policy) == unless-stopped ]]; then exit 1; fi
    exec /bin/node --input-type=module - ;;
  "docker update --restart=unless-stopped $id") echo yes > /armed; echo unless-stopped > /policy ;;
  "docker inspect -f {{.HostConfig.RestartPolicy.Name}} $id") cat /policy ;;
  "docker update --restart=no $id") [[ $CASE != cleanup ]] || exit 1; echo no > /policy ;;
  "docker stop -t 180 $id") [[ $CASE != stop && $CASE != cleanup ]] ;;
  "sleep 5")
    if [[ -e /sample ]]; then
      if [[ $CASE == walletOnce ]]; then cat /good > /proc/net/tcp; fi
      if [[ $CASE =~ ^(warm|warmRestart|retryRestart)$ && ! -e /ready ]]; then
        cat /good > /proc/net/tcp
        echo up > /activate
        until [[ -e /ready ]]; do /bin/pause 0.01; done
      fi
    fi
    echo next > /sample ;;
  "sleep 12") echo yes > /quiet ;;
  *) echo "$tool" >> /unexpected; exit 97 ;;
esac
"""


def populate(root, node, case):
    for folder in ["bin", "etc/cloud", "etc/systemd/system", "usr/local/sbin",
                   "var/lib", "dev", "proc/1", "proc/net", "tmp"]:
        (root / folder).mkdir(parents=True, exist_ok=True)
    for tool in ["bash", "cat", "tail", "grep", "mkdir", "tar", "chmod", "sha256sum", "timeout", "node"]:
        src = node if tool == "node" else "/usr/bin/" + tool
        shutil.copy(src, root / "bin" / tool)
        libs = subprocess.check_output(["/usr/bin/ldd", src], text=True)
        if "not found" in libs:
            raise RuntimeError("missing dependency")
        for path in re.findall(r"(/\S+) \(0x", libs):
            dest = root / path[1:]
            if not dest.exists():
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy(path, dest)
    shutil.copy("/usr/bin/sleep", root / "bin/pause")
    for tool in COMMANDS:
        path = root / "bin" / tool
        path.write_text(STUB)
        path.chmod(0o700)
    with tarfile.open(root / "archive.tar", "w") as tar:
        for name in ["bin/sample", "lib/sample", "package.json", "package-lock.json"]:
            entry = tarfile.TarInfo(name)
            entry.size = 2
            tar.addfile(entry, io.BytesIO(b"{}"))
    (root / "dev/null").touch()
    (root / "restarts").write_text("0\n")
    (root / "policy").write_text("no\n")
    (root / "proc/1/comm").write_text("systemd\n")
    version = "22.04" if case == "release" else "24.04"
    serial = "20261212" if case == "serial" else "20261213"
    (root / "etc/os-release").write_text(f"ID=ubuntu\nVERSION_ID={version}\n")
    (root / "etc/cloud/build.info").write_text(f"build_name: server\nserial: {serial}\n")
    if case == "linked":
        (root / STATE).symlink_to("absent")
    if case == "existing":
        (root / DATA).mkdir()
        (root / DATA / "marker").write_text("sentinel\n")
    for table in ["tcp", "tcp6", "udp", "udp6"]:
        rows = ["sl local_address rem_address st"]
        if table == "tcp":
            ip = "00000000" if case == "exposure" else "0100007F"
            rows.append(f"0: {ip}:{12037:04X} 00000000:0000 0A")
            (root / "good").write_text("\n".join(rows) + "\n")
            if case in OFFLINE:
                rows.pop()
            if case in ("wallet", "walletOnce", "coldWallet"):
                rows.append(f"1: 0100007F:{12039:04X} 00000000:0000 0A")
        if table == "udp" and case == "dns":
            rows.append(f"0: 00000000:{5349:04X} 00000000:0000 07")
        (root / "proc/net" / table).write_text("\n".join(rows) + "\n")


def serve(case, reads):
    class Response(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            if self.path == "/":
                reads.append("info")
                payload = {
                    "version": "8.0.0", "network": "regtest" if case == "network" else "main",
                    "chain": {"height": 42, "tip": "invalid" if case == "tip" else TIP,
                              "progress": 1, "options": {"spv": case == "spv" or (case == "modeOnce" and len(reads) == 1), "prune": case != "prune"}},
                    "pool": {"inbound": int(case == "inbound"), "outbound": 3, "public": {"listen": False}},
                }
            elif self.path == "/block/" + TIP:
                reads.append("block")
                payload = {"height": 42, "hash": "a" * 64 if case == "block" or (case == "blockOnce" and len(reads) == 2) else TIP, "time": 1609459200}
            else:
                reads.append("unexpected")
                self.send_error(404)
                return
            data = json.dumps(payload).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
    server = HTTPServer(("127.0.0.1", 12037), Response, bind_and_activate=False)
    server.server_bind()
    server.timeout = 0.02
    return server


def enter(root):
    # The workflow already provides uid 0. Retain only the numeric identity for Bash.
    libc = ctypes.CDLL(None, use_errno=True)
    cap = ctypes.CDLL("libcap.so.2")
    cap.cap_init.restype = ctypes.c_void_p
    cap.cap_set_proc.argtypes = [ctypes.c_void_p]
    os.chroot(root)
    os.chdir("/")
    os.setgroups([])
    # PR_SET_NO_NEW_PRIVS and locked SECBIT_NOROOT prevent privilege regain on exec.
    if libc.prctl(38, 1, 0, 0, 0) or libc.prctl(28, 3, 0, 0, 0):
        raise RuntimeError("cannot restrict exec")
    empty = cap.cap_init()
    if not empty or cap.cap_set_proc(empty):
        raise RuntimeError("cannot clear capabilities")


def read(root, path):
    file = root / path
    return file.read_text().strip() if file.is_file() else ""


def attempt(root, case, command=("/bin/bash", "/user-data.sh")):
    (root / "calls").write_text("")
    (root / "observations").write_text("")
    reads = []
    with serve(case, reads) as server:
        stopped = threading.Event()
        offline = case in OFFLINE
        if not offline:
            server.server_activate()

        def respond():
            if offline:
                while not (root / "activate").exists():
                    if stopped.wait(0.01):
                        return
                server.server_activate()
                (root / "ready").touch()
            while not stopped.is_set():
                server.handle_request()

        process = subprocess.Popen(
            command, env={"CASE": case, "PATH": "/bin", "LC_ALL": "C"},
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            close_fds=True, start_new_session=True, preexec_fn=lambda: enter(root), text=True)
        thread = threading.Thread(target=respond, daemon=True)
        thread.start()
        try:
            output, errors = process.communicate(timeout=45)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
            raise
        finally:
            stopped.set()
            thread.join()
    if (root / "unexpected").exists() or "unexpected" in reads:
        raise RuntimeError("unexpected command or request")
    recipe = root / STATE / "context/Dockerfile"
    return dict(code=process.returncode, output=output, errors=errors, reads=reads,
                observations=read(root, "observations").splitlines(),
                calls=read(root, "calls").splitlines(), policy=read(root, "policy"),
                marker=read(root, DATA / "marker"), sources=read(root, STATE / "frozen.list"),
                image=read(root, STATE / "image.id"), container=read(root, STATE / "container.id"),
                recipe=hashlib.sha256(recipe.read_bytes()).hexdigest() if recipe.exists() else "")


def recovery(root):
    # Simulate only direct unit dependencies and restoration of a saved policy.
    # Execute the emitted pre-start program, never a command from a unit string.
    config = configparser.ConfigParser(interpolation=None)
    config.read(root / "etc/systemd/system/docker.service.d/50-hns-ingress.conf")
    after = config.get("Unit", "After", fallback="").split()
    bound = config.get("Unit", "BindsTo", fallback="").split()
    guard = config.get("Service", "ExecStartPre", fallback="")
    if guard and guard != "/usr/local/sbin/hns-filter-ready":
        raise RuntimeError("unsupported pre-start command")
    data = root / DATA / "marker"
    data.write_text("preserved\n")
    cid = read(root, STATE / "container.id")
    for condition in ("dockerDown", "filterDown"):
        yield attempt(root, condition, ("/usr/local/sbin/hns-status",))
    for condition in ("filterDown", "noTransit", "healthy"):
        blocked = condition == "filterDown" and "hns-ingress.service" in set(after).intersection(bound)
        pre = attempt(root, condition, (guard,)) if guard and not blocked else None
        eligible = not blocked and (not pre or pre["code"] == 0)
        start = None
        if eligible and read(root, "policy") == "unless-stopped":
            start = attempt(root, condition, ("/bin/docker", "start", cid))
        yield dict(blocked=blocked, pre=pre, start=start, marker=read(root, DATA / "marker"))
    (root / "restarts").write_text("2\n")
    yield attempt(root, "healthy", ("/usr/local/sbin/hns-status",))


def original(v2):
    # The offline checkout has depth two. Both commits under comparison
    # have the pinned v2 blob in their parent. Undo its edits by line range
    # and require the exact original digest before any use.
    if hashlib.sha256(v2).hexdigest() != "5025d07f32e4925d4cf01ff8257523d80e3e1a551ee079a436c295fa906714d1":
        raise RuntimeError("missing v2 baseline")
    lines = v2.decode().splitlines(keepends=True)

    def span(first, last):
        return "".join(lines[first - 1:last])

    rules = span(97, 98)
    result = "".join([
        span(1, 34), lines[34].split(" \\")[0] + "; do\n", span(37, 91), span(110, 111),
        "  " + rules.replace("\n", "\n  ").rstrip() + "\n", span(113, 113), span(115, 167),
        lines[167].replace(" --iidfile image.id", ""),
        "  image=$(docker image inspect --format '{{.Id}}' hns-local:bootstrap)\n",
        '  echo "$image" > image.id\n', span(170, 170), span(172, 178),
        "systemctl is-active --quiet docker.service hns-ingress.service\n", rules,
        span(181, 189), "const " + lines[204].lstrip(),
        "".join(line[2:] for line in lines[212:224]), span(190, 202),
        "".join(line[2:] for line in lines[224:234]), span(236, 252), span(254, 257),
        "    if /usr/local/sbin/hns-status >/dev/null 2>&1; then break; fi\n", span(268, 278),
    ]).encode()
    if len(result) != 11172 or hashlib.sha256(result).hexdigest() != HELD:
        raise RuntimeError("original fixture mismatch")
    return result


def main():
    case, node = sys.argv[1:]
    if os.geteuid() != 0 or [name for _, name in socket.if_nameindex()] != ["lo"]:
        raise RuntimeError("requires the offline root namespace")
    source = Path(__file__).with_name("user-data.sh")
    previous = sys.stdin.buffer.read()
    raw = original(previous) if previous else source.read_bytes()
    if hashlib.sha256(raw).hexdigest() != (HELD if previous else DIGEST) or source.stat().st_mode & 0o111:
        raise RuntimeError("unapproved fixture")
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        populate(root, node, case)
        (root / "user-data.sh").write_bytes(raw)
        results = [attempt(root, case)]
        if case == "success":
            results.append(attempt(root, case))
        if case == "recovery" and results[0]["code"] == 0:
            results.extend(recovery(root))
        print(json.dumps(results))


if __name__ == "__main__":
    main()
