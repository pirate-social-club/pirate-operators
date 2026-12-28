#!/usr/bin/env python3
"""Install one Swarm writer: Bee, the proxy and, on a server of its own, a TLS front end.

    sudo /usr/bin/python3 -I -B install-writer.py CHOICES PAYLOAD_DIRECTORY

With `site` in the choices it runs beside that site on one server (one_server.py).
The same command continues after any stop. It downloads nothing, sends no
transaction and prints only public values. Exit 3 means that it waits for the
site's public values.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import pwd
import re
import secrets
import socket
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))  # Isolated mode leaves this folder out.
from one_server import OWN_FILES, OneServer, OneServerHost, command, status  # noqa: E402
from writer_binding import BINDINGS, MIB, READ, BindingFile, Stop, compact, require, strict_json  # noqa: E402

PROGRAMS = {
    "bee": "a2a5ab6245100e08fdfaa56d2f75a38b07cb286e5ff3d7fd5143775c48e3bedd",  # 2.8.5, linux-amd64
    "caddy": "a563843e11cbce39c557bd429ebb787d56f49d51d9bbb3292cd9b36b37a60cdf",  # 2.11.9
    "node": "f3432a45b03b2da0d270095fdd8813dc34cbea73f5fc8b18c7a384b7cf9b333a",  # 24.18.1
    "bee-proxy.mjs": "760a795faf722248c3aef28b1a79e8e8b1670c4cdc0eaf9461ecb8cc0aa56459",
    "viewer-pieces.mjs": "1ae604e9c962d7a78094fac5b9b54400a3b5fb71db242af02bd2cfbfda8011c7",
}
BEE, TLS, PROXY = "pirate-writer-bee", "pirate-writer-tls", "pirate-writer-proxy"
PORTS = {BEE: 1633, TLS: 443, PROXY: 17633}
RENEWED, PROXY_UNIT, KEPT = ("node", "bee-proxy.mjs", "viewer-pieces.mjs"), PROXY + ".service", "kept.json"
NEEDED = {BEE: (1633, 1634), TLS: (80, 443), PROXY: (17633,)}  # Caddy opens 80 only to prove the names.
KEYS = ("swarm.key", "libp2p_v2.key", "pss.key")
DNS = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?!0x[0-9a-f]*\Z)(?=[0-9-]*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
RPC = re.compile(r"https://[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:/[A-Za-z0-9._~/?=&:-]*)?")
BEE_FLAGS = ("--node-mode=light", "--mainnet=true", "--network-id=1", "--api-addr=127.0.0.1:1633",
             "--swap-enable=false", "--swap-initial-deposit=0")
# The proxy judges its own settings. The store path is replaced by one that cannot
# exist, so this never locks or reads the real binding file.
CHECK = """import { readFileSync } from 'node:fs'
const [proxy, file] = process.argv.slice(1)
const { startProxy } = await import(proxy)
const settings = { ...JSON.parse(readFileSync(file, 'utf8')), batchBindingsFile: '/proc/none/batch-bindings.json' }
const server = startProxy(settings, { listenPort: 0 })
server.on('listening', () => server.close())"""
HARDENING = """NoNewPrivileges=true
PrivateTmp=true
PrivateDevices=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
UMask=0077
LimitCORE=0
Restart=on-failure
RestartSec=15

[Install]
WantedBy=multi-user.target
"""


class Host(OneServerHost):
    """Every effect on the machine except private files, so a test can stand in for one."""
    def __init__(self, root="/"):
        root = Path(root)
        self.state = root / "var/lib/pirate-writer-setup"  # The marker lives here, apart from the binding file.
        self.bindings = root / "var/lib/pirate-writer-bindings"
        self.data = root / "var/lib/pirate-writer-bee"
        self.etc, self.library = root / "etc/pirate-writer", root / "opt/pirate-writer"
        self.system, self.needrestart = root / "etc/systemd/system", root / "etc/needrestart"

    def check(self):
        require(os.geteuid() == 0, "root_required")
        require(sys.version_info >= (3, 11) and platform.system() == "Linux" and platform.machine() == "x86_64", "host_unsupported")
        require(os.path.isdir("/run/systemd/system"), "systemd_required")
        for tool in ("/usr/bin/systemd-run", "/usr/bin/systemctl", "/usr/sbin/useradd", "/usr/bin/flock"):
            require(os.path.exists(tool), "host_tool_missing", path=tool)

    def run(self, argv, code, allow=(0,), seconds=120, **options):
        done = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd="/",
                              timeout=seconds, env={"HOME": "/var/empty", "PATH": "/usr/sbin:/usr/bin:/sbin:/bin"}, **options)
        require(done.returncode in allow, code, exit=done.returncode)
        return done.stdout.decode().strip()

    def account(self, name):
        try:
            row = pwd.getpwnam(name)
        except KeyError:
            self.run(["/usr/sbin/useradd", "--system", "--user-group", "--home-dir", "/var/empty", "--no-create-home",
                      "--shell", "/usr/sbin/nologin", name], "account_failed")
            row = pwd.getpwnam(name)
        require(row.pw_uid != 0, "account_unsafe", account=name)
        return row.pw_uid, row.pw_gid

    def initialize_node(self, argv, password):
        """`bee init` makes the keys, or reads the ones it made before. It gets no network."""
        rows = (f"User={BEE}", f"Group={BEE}", "PrivateNetwork=yes", "UMask=0077", "PrivateTmp=yes", "ProtectHome=yes",
                "NoNewPrivileges=yes", "LimitCORE=0", f"LoadCredential=bee.password:{password}")
        self.run(["/usr/bin/systemd-run", "--wait", "--collect", "--quiet", "--pipe", *(f"--property={row}" for row in rows),
                  "--setenv=HOME=/var/empty", "/bin/sh", "-ec", 'exec "$@" --password-file="$CREDENTIALS_DIRECTORY/bee.password"',
                  "bee-init", *argv], "bee_init_failed")

    def check_settings(self, argv, ids):
        self.run(argv, "proxy_settings_refused", user=ids[0], group=ids[1], extra_groups=[], seconds=30)

    def systemctl(self, *args, allow=(0,), seconds=120):
        return self.run(["/usr/bin/systemctl", *args], "systemctl_failed", allow, seconds=seconds)

    def listening(self, port):
        with socket.socket() as s:
            s.settimeout(1)
            return s.connect_ex(("127.0.0.1", port)) == 0


class Setup(OneServer, BindingFile):
    def __init__(self, host, choices, payload):
        self.h, self.c, self.payload = host, choices, Path(payload)

    def main(self):
        self.h.check()
        self.root = (os.geteuid(), os.getegid())
        self.state = self.directory(self.h.state, self.root, 0o700)
        try:
            try:
                fcntl.flock(self.state, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                raise Stop("setup_already_running")
            return self.steps()
        finally:
            os.close(self.state)

    def steps(self):
        self.mode()
        beside = "site" in self.c
        if self.c.get("namesInside"):  # Only such a site has private Live.
            self.h.author_account()  # Its number is fixed, so it comes before the two others.
        self.bee, self.proxy = self.h.account(BEE), self.h.account(PROXY)
        self.binding_file()  # First, so a lost file stops everything else too.
        self.etc = self.directory(self.h.etc, self.root, 0o755)
        self.programs([name for name in PROGRAMS if name != "caddy" or not beside])
        if beside:
            self.limits()
        sites = self.known_sites()
        if sites:
            self.settings("public.json.next", sites)
            node, proxy = str(self.h.library / "node"), str(self.h.library / "bee-proxy.mjs")
            self.h.check_settings([node, "--input-type=module", "-e", CHECK, proxy, str(self.h.etc / "public.json.next")], self.proxy)
        address = self.node()
        self.keep_running()
        self.put_unit(BEE, self.bee_unit())
        if beside:
            self.start(BEE, "bee", "bee.env", "network.nft")
        else:
            self.replace(self.etc, "Caddyfile", [self.caddyfile().encode()], 0o644, self.root)
            self.put_unit(TLS, self.tls_unit())
            self.start(BEE, "bee", "bee.env")
            self.start(TLS, "caddy", "Caddyfile")
        public = {"swarmNodeUrl": "https://" + self.c["writerHost"], "swarmGatewayUrl": "https://" + self.c["gatewayHost"],
                  "paidOwner": address}
        if beside:
            self.remember(public)
        if not sites:
            raise Stop("awaiting_site", 3, public=public, **({"say": status(self.h)["say"]} if beside else {}))
        self.start_proxy(sites)
        return {"status": "installed", "public": public}

    def start_proxy(self, sites):
        """The only place that starts the proxy. The binding file is proved again first."""
        self.binding_file()
        self.settings("public.json", sites)
        self.put_unit(PROXY, self.proxy_unit(len(sites)))
        self.start(PROXY, "bee-proxy.mjs", "viewer-pieces.mjs", "public.json", "node")

    def renew(self):
        """`--programs`: this release's proxy, or the one that `--keep` put into the folder, on the settings, rights and
        records that are there. Bee keeps running. After a stop anywhere either one can follow."""
        with self.locked():
            rows = list(self.listed())
            require(len(rows) == 2 and rows[0] and rows[0] == rows[1], "writer_not_installed")
            info, kept = os.lstat(self.payload), self.payload / KEPT
            require((info.st_uid, info.st_gid) == self.root and not info.st_mode & 0o022, "payload_folder_unsafe")
            pins = strict_json(kept.read_bytes(), "payload_invalid") if kept.exists() else {name: PROGRAMS[name] for name in RENEWED}
            require(set(pins) == {*RENEWED, *((*OWN_FILES, PROXY_UNIT) if kept.exists() else ())}, "payload_invalid")
            for name, pin in pins.items():
                require(self.digest(self.payload / name) == pin, "payload_digest_mismatch", file=name)
            self.proxy, own = self.h.account(PROXY), self.payload if kept.exists() else Path(__file__).parent
            # A proxy that refuses these settings never replaces the one that runs with them.
            self.h.check_settings([str(self.payload / "node"), "--input-type=module", "-e", CHECK, str(self.payload / "bee-proxy.mjs"),
                                   str(self.h.etc / "public.json")], self.proxy)
            self.binding_file()
            self.programs(RENEWED, pins)
            for name in OWN_FILES:
                self.put_file(self.h.library, name, (own / name).read_text())
            self.put_unit(PROXY, (own / PROXY_UNIT).read_text() if kept.exists() else self.proxy_unit(len(rows[0])))
            self.start(PROXY, "bee-proxy.mjs", "viewer-pieces.mjs", "public.json", "node")
        return {"status": "renewed"}

    def keep_programs(self):
        """`--keep`: the installed proxy with its unit, for the way back. An installer from before `--programs` could
        not bring its own proxy back, so the newer one does it from this folder. The list is written last."""
        with self.locked():
            require(list(self.listed()), "writer_not_installed")
            files, pins = {name: self.h.library / name for name in (*RENEWED, *OWN_FILES)}, {}
            for name, path in {**files, PROXY_UNIT: self.h.system / PROXY_UNIT}.items():
                data = path.read_bytes()
                self.put_file(self.payload, name, data, 0o755 if name in RENEWED else 0o644)
                pins[name] = hashlib.sha256(data).hexdigest()
            self.put_file(self.payload, KEPT, compact(pins))
        return {"status": "kept"}

    # Programs, node identity and services.

    def programs(self, names, pins=None):
        at = self.directory(self.h.library, self.root, 0o755)
        try:
            for name in names:
                pin = (pins or PROGRAMS)[name]
                if self.digest(self.h.library / name) != pin:
                    try:
                        with open(self.payload / name, "rb") as source:
                            self.replace(at, name, iter(lambda: source.read(MIB), b""), 0o755, self.root, pin)
                    except FileNotFoundError:
                        raise Stop("payload_file_missing", file=name)
        finally:
            os.close(at)

    def digest(self, path):
        if not path.is_file() or path.is_symlink():
            return None
        with open(path, "rb") as f:
            return hashlib.file_digest(f, "sha256").hexdigest()

    def node(self):
        """The node's key owns the storage. Make it once, and never let Bee make another."""
        os.close(self.directory(self.h.data, self.bee, 0o700))
        keys, record = self.h.data / "keys", self.read(self.state, "node.json", self.root, 0o600)
        password = self.read(self.etc, "bee.password", self.root, 0o600)
        self.replace(self.etc, "bee.env", [f"BEE_BLOCKCHAIN_RPC_ENDPOINT={self.c['gnosisRpcUrl']}\n".encode()], 0o600, self.root)
        if record is None:
            require("node.json" not in os.listdir(self.state), "node_record_invalid")
            if password is None:
                require(not os.path.lexists(keys) and "bee.password" not in os.listdir(self.etc), "node_password_lost")
                self.replace(self.etc, "bee.password", [secrets.token_hex(32).encode()], 0o600, self.root)
            self.h.initialize_node([str(self.h.library / "bee"), "init", f"--data-dir={self.h.data}", *BEE_FLAGS],
                                   self.h.etc / "bee.password")
        address = self.node_address(keys)
        if record is None:
            self.replace(self.state, "node.json", [compact({"address": address}).encode()], 0o600, self.root)
        else:
            require(password, "node_password_lost")
            require(record == compact({"address": address}).encode(), "node_identity_changed")
        return address

    def node_address(self, keys):
        try:
            at = os.open(keys, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except OSError:
            raise Stop("node_identity_lost", path=str(keys))
        try:
            for name in KEYS:
                data = self.read(at, name, self.bee, 0o600)
                require(data, "node_identity_lost", path=str(keys / name))
                fd = os.open(name, READ, dir_fd=at)  # Bee does not sync its keys.
                os.fsync(fd)
                os.close(fd)
                if name == "swarm.key":
                    address = "0x" + strict_json(data, "node_key_invalid").get("address", "").lower()
            os.fsync(at)
        finally:
            os.close(at)
        parent = os.open(keys.parent, os.O_RDONLY | os.O_DIRECTORY)
        os.fsync(parent)
        os.close(parent)
        require(re.fullmatch("0x(?!0+$)[0-9a-f]{40}", address), "node_key_invalid")
        return address

    def settings(self, name, sites):
        value = {"writerHost": self.c["writerHost"], "gatewayHost": self.c["gatewayHost"],
                 "batchBindingsFile": str(self.h.bindings / BINDINGS), "deniedBatches": self.c.get("deniedBatches", []),
                 **({"retainedBatches": self.c["retainedBatches"]} if "retainedBatches" in self.c else {}), "sites": sites, **self.viewers()}
        self.replace(self.etc, name, [(json.dumps(value, indent=2) + "\n").encode()], 0o644, self.root)

    def put_unit(self, name, text):
        at = os.open(self.h.system, os.O_RDONLY | os.O_DIRECTORY)
        try:
            self.replace(at, name + ".service", [text.encode()], 0o644, self.root)
        finally:
            os.close(at)

    def start(self, name, *files):
        """Restart only when a file of this service differs from the ones it last started with."""
        unit, wanted = name + ".service", hashlib.sha256()
        for path in (self.h.system / unit, *((self.h.library if f in PROGRAMS else self.h.etc) / f for f in files)):
            wanted.update(self.digest(path).encode())
        record, wanted = f"started-{name}.json", compact(wanted.hexdigest()).encode()
        active = self.h.systemctl("is-active", unit, allow=(0, 3, 4)) == "active"
        if active and self.read(self.state, record, self.root, 0o600) == wanted:
            return
        for port in () if active else NEEDED[name]:
            require(not self.h.listening(port), "port_in_use", port=port)
        self.h.systemctl("daemon-reload")
        self.h.systemctl("enable", unit)
        self.h.systemctl("restart", unit)
        for _ in range(120):
            if self.h.systemctl("is-active", unit, allow=(0, 3, 4)) == "active" and self.h.listening(PORTS[name]):
                return self.replace(self.state, record, [wanted], 0o600, self.root)
            time.sleep(0.5)
        raise Stop("service_not_ready", service=unit)

    def caddyfile(self):
        # Caddy replaces any X-Real-IP that a caller sends. The proxy trusts only this one.
        return f"""{{
	admin off
	persist_config off
	auto_https disable_redirects
	servers {{
		strict_sni_host on
		protocols h1 h2
		timeouts {{
			read_header 8s
			idle 45s
		}}
	}}
}}
{self.c['writerHost']}, {self.c['gatewayHost']} {{
	tls {{
		issuer acme {{
			dir https://acme-v02.api.letsencrypt.org/directory
		}}
	}}
	header -Server
	reverse_proxy 127.0.0.1:17633 {{
		header_up X-Real-IP {{remote_host}}
	}}
}}
"""

    def unit(self, title, conditions, service):
        return (f"[Unit]\nDescription={title}\nWants=network-online.target\nAfter=network-online.target\n{conditions}\n"
                f"[Service]\nType=simple\n{service}{HARDENING}")

    def bee_unit(self):
        # Without its keys Bee would start as a new node that owns none of the storage.
        needed = "".join(f"ConditionFileNotEmpty={self.h.data / 'keys' / name}\n" for name in KEYS)
        flags = [*BEE_FLAGS, "--cache-capacity=500000"] if "site" in self.c else BEE_FLAGS
        unit = self.unit("Swarm light node for Live", needed, f"""User={BEE}
Group={BEE}
WorkingDirectory={self.h.data}
ReadWritePaths={self.h.data}
LoadCredential=bee.password:{self.h.etc / 'bee.password'}
EnvironmentFile={self.h.etc / 'bee.env'}
Environment=HOME=/var/empty
ExecStart={self.h.library / 'bee'} start --data-dir={self.h.data} --password-file=%d/bee.password --p2p-addr=:1634 {' '.join(flags)}
TimeoutStopSec=120
LimitNOFILE=65536
MemoryMax=2450M
CapabilityBoundingSet=
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
""")
        return self.behind_site(unit, bee=True) if "site" in self.c else unit

    def tls_unit(self):
        return self.unit("HTTPS front end of the Swarm writer", "", f"""DynamicUser=yes
User={TLS}
StateDirectory={TLS}
StateDirectoryMode=0700
Environment=HOME=/var/lib/{TLS} XDG_CONFIG_HOME=/var/lib/{TLS}/config XDG_DATA_HOME=/var/lib/{TLS}/data
ExecStart={self.h.library / 'caddy'} run --config {self.h.etc / 'Caddyfile'} --adapter caddyfile
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
MemoryMax=256M
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
""")

    def proxy_unit(self, sites):
        # Each site can hold 16 uploads of 16 MiB in memory. The rest, with the
        # viewers' 64 MiB of pieces, peaked at 270 MiB. Beside a site, Bee's 2450 and this fit into the slice.
        unit = self.unit("Swarm writer proxy", "", f"""User={PROXY}
Group={PROXY}
ReadWritePaths={self.h.bindings}
ExecStart={self.h.library / 'node'} {self.h.library / 'bee-proxy.mjs'} {self.h.etc / 'public.json'}
MemoryMax={360 + 256 * sites}M
CapabilityBoundingSet=
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
""")
        return self.behind_site(unit) if "site" in self.c else unit


def load_choices(path):
    with open(path, "rb") as f:
        data = f.read(16385)
    require(len(data) <= 16384, "choices_invalid")
    c = strict_json(data, "choices_invalid")
    needed, optional = {"writerHost", "gatewayHost", "gnosisRpcUrl"}, {"sites", "deniedBatches", "retainedBatches", "site", "lineMbit"}
    require(type(c) is dict, "choices_invalid")
    inside = type(c.get("site")) is str and not {"writerHost", "gatewayHost"} & set(c)
    if inside:  # A site that plays its own Lives needs no public name for its writer.
        c.update(writerHost="writer." + c["site"], gatewayHost="gateway." + c["site"])
    require(needed <= set(c) <= needed | optional, "choices_invalid")
    for name in ("writerHost", "gatewayHost"):
        require(type(c[name]) is str and len(c[name]) <= 253 and DNS.fullmatch(c[name]), "choices_invalid", field=name)
    require(c["writerHost"] != c["gatewayHost"], "choices_invalid", field="gatewayHost")
    require(type(c["gnosisRpcUrl"]) is str and RPC.fullmatch(c["gnosisRpcUrl"]), "choices_invalid", field="gnosisRpcUrl")
    # The proxy checks what these lists hold.
    if "site" in c:
        # The site's setup hands over the entry of the site, so it cannot be here as well.
        require(type(c["site"]) is str and len(c["site"]) <= 200 and DNS.fullmatch(c["site"]) and "sites" not in c
                and c["site"] not in (c["writerHost"], c["gatewayHost"]), "choices_invalid", field="site")
    # Beside a site the viewers must leave it a quarter of the line, so its speed is needed.
    require(("lineMbit" in c) == ("site" in c) and type(c.get("lineMbit", 100)) is int and 100 <= c.get("lineMbit", 100) <= 100000,
            "choices_invalid", field="lineMbit")
    for name in (optional - {"site", "lineMbit"}) & set(c):
        require(type(c[name]) is list, "choices_invalid", field=name)
    return {**c, "namesInside": True} if inside else c


if __name__ == "__main__":
    os.umask(0o077)
    try:
        done = command(sys.argv[1:], Host(), Setup, load_choices)
        if done is not None:
            sys.exit(done)
        if len(sys.argv) != 3:
            raise Stop("usage", use="install-writer.py CHOICES PAYLOAD_DIRECTORY, or --status")
        print(json.dumps(Setup(Host(), load_choices(sys.argv[1]), sys.argv[2]).main()))
    except Stop as stop:
        print(compact(stop.report), file=sys.stdout if stop.status == 3 else sys.stderr)
        sys.exit(stop.status)
    except OSError as error:  # A full or failing disk. The same command continues later.
        print(json.dumps({"error": "io_failed", "reason": os.strerror(error.errno or 0), "path": str(error.filename)}), file=sys.stderr)
        sys.exit(1)
