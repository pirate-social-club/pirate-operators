"""Offline end-to-end proof of stock Host.activation, Host.authority, and Host.public
through Watcher.activation, start.activation, start.advance, and start.reopen.

Uses a disposable private scratch copy of the pinned CLI loader with ONLY
PARTS['readiness'] and PARTS['host'] refreshed (never modifying repo loader pins),
genuine product-produced installation fixtures (Anvil 6343, composeHost,
initWeb2HostIssuer, runWeb2HostProvision, startWeb2HostAgent,
createWeb2GrantClient, web2-managed-delivery-cli.ts, createWeb2SigningJournal,
web2PublishingActivationBodyFor), REAL Node CLIs:
  - deploy/linux/web2-setup-activation-cli.ts
  - deploy/linux/web2-host-inspect-cli.ts
  - deploy/linux/web2-managed-delivery-cli.ts
and real local loopback TLS/HTTPS + actual startPairedOperator proxy on
127.0.0.1:8789 with strict loopback-only socket enforcement (zero ambient network).

Zero synthetic control/activation-proof.json or control/activation-authority.json
files are ever trusted or required. Run with /usr/bin/python3 -I -B and Node 24.
"""
from contextlib import contextmanager, redirect_stdout
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

REPO_ROOT = Path(__file__).resolve().parent.parent
LINUX = REPO_ROOT / "deploy/linux"
FIXTURE_TS = REPO_ROOT / "test/web2-setup-activation-fixture.ts"
TSX_LOADER = REPO_ROOT / "apps/community-wizard/node_modules/tsx/dist/loader.mjs"


def find_node():
    node = shutil.which("node")
    if node:
        return node
    nvm = Path.home() / ".nvm/versions/node"
    if nvm.is_dir():
        for entry in sorted(nvm.iterdir(), reverse=True):
            cand = entry / "bin/node"
            if cand.is_file():
                return str(cand)
    raise RuntimeError("node binary not found")


NODE_BIN = find_node()


def thaw_tree(root_path: Path):
    if not root_path.exists():
        return
    for cur, _dirs, files in os.walk(root_path):
        try:
            os.chmod(cur, 0o755)
        except OSError:
            pass
        for name in files:
            try:
                os.chmod(os.path.join(cur, name), 0o644)
            except OSError:
                pass


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def make_tls_material(directory: Path, cn: str):
    ca_key, ca_crt = directory / f"ca-{cn}.key", directory / f"ca-{cn}.crt"
    srv_key, srv_csr, srv_crt = directory / f"srv-{cn}.key", directory / f"srv-{cn}.csr", directory / f"srv-{cn}.crt"
    ext = directory / f"ext-{cn}.cnf"
    ext.write_text(f"subjectAltName=DNS:{cn}\nextendedKeyUsage=serverAuth\n")
    subprocess.run(
        ["/usr/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
         "-keyout", str(ca_key), "-out", str(ca_crt), "-days", "2", "-subj", f"/CN=Test CA {cn}"],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    subprocess.run(
        ["/usr/bin/openssl", "req", "-newkey", "rsa:2048", "-nodes",
         "-keyout", str(srv_key), "-out", str(srv_csr), "-subj", f"/CN={cn}"],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    subprocess.run(
        ["/usr/bin/openssl", "x509", "-req", "-in", str(srv_csr),
         "-CA", str(ca_crt), "-CAkey", str(ca_key), "-CAcreateserial",
         "-out", str(srv_crt), "-days", "2", "-extfile", str(ext)],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    return ca_crt, srv_crt, srv_key


PAIRED_PROXY_RUNNER = """
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { startPairedOperator } from "./deploy/linux/bootstrap-local-target.ts";
const opts = JSON.parse(process.argv[1]);
const paired = await startPairedOperator({
  installationId: opts.installationId,
  frontPort: opts.frontPort,
  innerPort: opts.innerPort,
  setup: "linux-web2",
  siteRuns: true,
  pairingSecret: randomBytes(32),
  pairingNonceDirectory: opts.nonceDir,
  ownerLink: () => { throw new Error("owner_link_no_request"); },
  assertHeld: async () => {},
  createRuntime: async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
    });
    return {
      server,
      listen: (port) => new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      }),
      close: () => new Promise((resolve) => server.close(() => resolve())),
    };
  },
});
console.log(JSON.stringify({ ready: true, frontPort: opts.frontPort }));
process.stdin.resume();
process.stdin.on("end", async () => { await paired.close(); process.exit(0); });
"""


def load_scratch_pinned_cli(scratch_dir: Path):
    """Copy web2-host-setup-cli.py and web2-host-setup/ into disposable private
    scratch and refresh ONLY PARTS['readiness'] and PARTS['host'] to test
    unsubclassed stock Host."""
    dst_linux = scratch_dir / "linux"
    dst_parts = dst_linux / "web2-host-setup"
    dst_linux.mkdir(mode=0o700, parents=True)
    shutil.copytree(LINUX / "web2-host-setup", dst_parts)
    readiness_sha = hashlib.sha256((dst_parts / "readiness.py").read_bytes()).hexdigest()
    host_sha = hashlib.sha256((dst_parts / "host.py").read_bytes()).hexdigest()
    cli_src = (LINUX / "web2-host-setup-cli.py").read_text(encoding="utf-8")
    if '"readiness":' in cli_src:
        cli_src, rcount = re.subn(
            r'("readiness":\s*")[0-9a-f]{64}(")',
            rf"\g<1>{readiness_sha}\g<2>",
            cli_src,
            count=1,
        )
        assert rcount == 1, "expected PARTS['readiness'] entry in web2-host-setup-cli.py"
        updated, hcount = re.subn(
            r'("host":\s*")[0-9a-f]{64}(")',
            rf"\g<1>{host_sha}\g<2>",
            cli_src,
            count=1,
        )
        assert hcount == 1, "expected PARTS['host'] entry in web2-host-setup-cli.py"
    else:
        updated, hcount = re.subn(
            r'(\n\s*)("host":\s*")[0-9a-f]{64}(")',
            rf'\g<1>"readiness": "{readiness_sha}",\g<1>\g<2>{host_sha}\g<3>',
            cli_src,
            count=1,
        )
        assert hcount == 1, "expected PARTS['host'] entry in web2-host-setup-cli.py"
    dst_cli = dst_linux / "web2-host-setup-cli.py"
    dst_cli.write_text(updated, encoding="utf-8")
    dst_cli.chmod(0o600)

    # Clear any previously loaded web2_host_setup_* modules so the scratch copy loads cleanly.
    for mod in [k for k in sys.modules if k.startswith("web2_host_setup_")]:
        del sys.modules[mod]
    spec = importlib.util.spec_from_file_location("scratch_watcher_cli", dst_cli)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module, dst_cli


def build_product_fixture(out_dir: Path, stage: str, hostname: str, now_sec: int, legacy: bool = False):
    out_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    env = dict(os.environ)
    env.pop("NODE_PATH", None)
    env.pop("NODE_OPTIONS", None)
    cmd = [
        NODE_BIN,
        str(FIXTURE_TS),
        "--out", str(out_dir),
        "--stage", stage,
        "--hostname", hostname,
        "--now", str(now_sec),
        "--emit-systemd",
    ]
    if legacy:
        cmd.append("--legacy")
    done = subprocess.run(cmd, cwd=str(REPO_ROOT), env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=180)
    if done.returncode != 0:
        raise AssertionError(f"fixture builder failed ({done.returncode}): {done.stderr}\n{done.stdout}")
    return json.loads(done.stdout)


def current_process_identity():
    pid = os.getpid()
    stat_text = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
    fields = stat_text.rpartition(")")[2].strip().split()
    pid_ns = os.readlink(f"/proc/{pid}/ns/pid")
    net_ns = os.readlink(f"/proc/{pid}/ns/net")
    return dict(
        hostPid=pid,
        hostStartTicks=fields[19],
        hostGroup=int(fields[2]),
        hostSession=int(fields[3]),
        uid=os.getuid(),
        pidNamespace=pid_ns,
        networkNamespace=net_ns,
    )


def write_live_service_lease(control_dir: Path, installation_id: str, operation_id: str, boot_id: str):
    """Write a real active-web2-service.json and service-boot-* operation lease
    owned by the current live process so real web2-host-inspect-cli.ts sees a genuine
    alive web2-service lease without mocking web2-host-inspect-cli.ts."""
    holder = current_process_identity()
    lock_path = control_dir / "active-web2-service.json"
    for entry in list(control_dir.iterdir()):
        if entry.is_dir() and entry.name.startswith("service-boot-"):
            shutil.rmtree(entry)
    lock_path.unlink(missing_ok=True)
    lock_doc = dict(
        schema="pirate.web2-service-control-lock/1",
        installationId=installation_id,
        operationId=operation_id,
        ownerKind="web2-service",
        bootId=boot_id,
        holder=holder,
    )
    lock_path.write_text(json.dumps(lock_doc) + "\n", encoding="utf-8")
    lock_path.chmod(0o600)
    boot_dir = control_dir / f"service-boot-{operation_id[-12:]}"
    boot_dir.mkdir(mode=0o700, exist_ok=True)
    op_path = boot_dir / "active-operation.json"
    op_doc = dict(
        schema="pirate.local-operation-lease/1",
        installationId=installation_id,
        operationId=operation_id,
        holder=holder,
        metadata={"kind": "web2-service-control"},
    )
    op_path.write_text(json.dumps(op_doc) + "\n", encoding="utf-8")
    op_path.chmod(0o600)


def clear_live_service_lease(control_dir: Path):
    (control_dir / "active-web2-service.json").unlink(missing_ok=True)
    for entry in list(control_dir.iterdir()):
        if entry.is_dir() and entry.name.startswith("service-boot-"):
            shutil.rmtree(entry)


class StockHostWatcherActivationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="stock-host-act-")
        os.chmod(self.tmp.name, 0o700)
        self.addCleanup(self.tmp.cleanup)
        self.scratch = Path(self.tmp.name)
        self.cli, self.scratch_cli_path = load_scratch_pinned_cli(self.scratch / "loader")
        self.first = sys.modules["web2_host_setup_first_run"]
        self.local = sys.modules["web2_host_setup_local"]
        self.machine = sys.modules["web2_host_setup_machine"]
        self.orig_snapshot = self.machine.snapshot
        self.start = sys.modules["web2_host_setup_start"]
        self.attended_unit = sys.modules["web2_host_setup_attended"].ATTENDED
        self._stop_active_public = None

    def _wire_stock_host_harness(self, fixture_info, *, hostname, now_sec):
        """Construct an UNSUBCLASSED stock cli.Host() backed by real on-disk
        product installation records, real Node CLIs (web2-setup-activation-cli.ts,
        web2-host-inspect-cli.ts, web2-managed-delivery-cli.ts), and real local
        loopback TLS/HTTPS + startPairedOperator proxy."""
        if self._stop_active_public is not None:
            self._stop_active_public()
            self._stop_active_public = None
        cli = self.cli
        exp = fixture_info["expected"]
        site = exp["installationId"]
        web_unit = f"pirate-web2-{site}.service"
        agent_unit = f"pirate-web2-agent-{site}.service"
        state_dir = Path(fixture_info["stateDir"])
        release_dir = Path(fixture_info["releaseRoot"])
        self.addCleanup(lambda: thaw_tree(release_dir))
        control_dir = state_dir / "control"
        host_dir = self.scratch / f"host-{site}"
        home_dir = self.scratch / f"home-{site}"
        inbox_dir = self.scratch / f"inbox-{site}"
        host_cfg = self.scratch / f"hostcfg-{site}"
        proc_dir = self.scratch / f"proc-{site}"
        groups_dir = self.scratch / f"groups-{site}"
        for d in (host_dir, home_dir, inbox_dir, host_cfg, proc_dir / "net", groups_dir):
            d.mkdir(mode=0o700, parents=True, exist_ok=True)

        # State owner file required by Setup.state_owner()
        self.addCleanup(lambda: shutil.rmtree(fixture_info["runtimeDir"], ignore_errors=True))
        owner_file = state_dir / "installation-owner.json"
        owner_file.write_text(json.dumps({"schema": "pirate.web2-state-owner/1", "installationId": site}) + "\n")
        owner_file.chmod(0o600)

        stock = cli.Host()
        stock.setup = host_dir / "setup"
        stock.keys = Path(fixture_info["keysDir"])
        stock.library = host_dir / "library"
        stock.runtime = host_dir / "run"
        stock.system = host_dir / "system"
        stock.commands = host_dir / "commands"
        for d in (stock.setup, stock.library, stock.runtime, stock.system, stock.commands):
            d.mkdir(mode=0o755, parents=True, exist_ok=True)
            d.chmod(0o755)
        open_bytes = (LINUX / "web2-upgrade-host/open.py").read_bytes()
        (stock.commands / "community-open").write_bytes(open_bytes)
        (stock.commands / "community-open").chmod(0o755)

        emitted_web = Path(fixture_info["emittedUnitPath"])
        web_unit_bytes = emitted_web.read_bytes()
        web_unit_sha = fixture_info["unitSha256"]
        service_user = fixture_info["serviceUser"]
        agent_unit_bytes = f"[Unit]\n[Service]\nUser={service_user}\nExecStart=/bin/true\n".encode()
        agent_unit_sha = hashlib.sha256(agent_unit_bytes).hexdigest()
        emitted_agent = host_dir / "emitted-agent.service"
        emitted_agent.write_bytes(agent_unit_bytes)

        # Write installed systemd units and drop-in matching Setup.install_units().
        (stock.system / agent_unit).write_bytes(agent_unit_bytes)
        (stock.system / web_unit).write_bytes(web_unit_bytes)
        drop_dir = stock.system / (web_unit + ".d")
        drop_dir.mkdir(mode=0o755, parents=True, exist_ok=True)
        drop_bytes = f"[Service]\nEnvironment=HOME={state_dir}\n".encode()
        (drop_dir / "site.conf").write_bytes(drop_bytes)

        # Prepare shipment + pinned choices + review.json + watcher.json via real Setup/Supervisor.
        shipment_pin = "1" * 64
        installer_info = dict(uid=os.getuid(), installationId="a" * 32, shipmentSha256=shipment_pin)
        choices = dict(
            hostname=hostname,
            serverIpv4="93.184.216.34",
            features=[],
            drawingSender=False,
            serviceUser=service_user,
            ports=dict(front=8789, inner=8790, upstream=31443),
            shipment=dict(sha256=shipment_pin),
            shared=dict(controller=exp["controller"], discussion=False),
        )
        setup = cli.Setup(stock, choices)
        setup.installer = installer_info
        setup.site_approved = True
        setup.root.mkdir(mode=0o755, parents=True, exist_ok=True)
        (setup.root / "lock").touch(mode=0o600)
        services_file = setup.root / "shared-services.json"
        services_file.write_text("{}")
        services_sha = hashlib.sha256(services_file.read_bytes()).hexdigest()
        provision_sha = "6" * 64
        identities = dict(
            communityId=exp["communityId"],
            addresses=dict(publisher=exp["publisher"]),
        )
        funding_req = [dict(name="publisher", address=exp["publisher"], minimumWei="100000000000000")]
        saved_compose = dict(
            review=dict(
                installationId=site,
                origin=exp["origin"],
                communityId=exp["communityId"],
                sourceHead=exp["releaseSourceHead"],
                artifactDigest=exp["releaseArtifactDigest"],
                addresses=identities["addresses"],
                features=[],
                issuerDigest=exp["issuerDigest"],
                servicesSha256=services_sha,
                provisionSha256=provision_sha,
                funding=funding_req,
                serverIpv4="93.184.216.34",
                signingOrigin="https://signing.example.test",
            ),
            files={"provision.json": provision_sha},
        )
        attended_out = setup.root / "attended/session-test"
        attended_out.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        attended_out.write_text("Private pairing code: " + "Z" * 43 + "\n")
        attended_out.chmod(0o600)

        setup.recorded(adopt=False)
        setup.done.update(
            choices=setup.fixed,
            shipment=shipment_pin,
            verify=dict(action="verify", shipmentSha256=shipment_pin,
                        release=str(release_dir), plans=str(state_dir / "plans")),
            clear=True,
            tools=str(release_dir),
            image=True,
            folders=True,
            engine=dict(gid=1001),
            issuer=dict(issuerDigest=exp["issuerDigest"]),
            identities=dict(identities=identities),
            measure=True,
            install=True,
            recognition=dict(servicesSha256=services_sha, checkedSha256=provision_sha),
            prepare=dict(attempt="setup-1", host=str(host_cfg), commitment=exp["commitment"]),
            review=exp["commitment"],
            signed=True,
            temporary_agent=["--agent"],
            provisioned=dict(
                unitName=web_unit,
                emittedUnitPath=str(emitted_web),
                unitSha256=web_unit_sha,
                installation=fixture_info["installationFile"],
            ),
            credential=dict(ref="service-auth"),
            agent_unit=dict(
                unitName=agent_unit,
                emittedUnitPath=str(emitted_agent),
                unitSha256=agent_unit_sha,
            ),
            units=True,
            ready=True,
            attended=dict(output=str(attended_out)),
        )
        self.enterContext(patch.object(stock, "interactive", lambda: False))
        setup.saved = saved_compose
        setup.shared_proof = setup.done["recognition"]
        setup.shared_settings(None)
        with self.assertRaises(cli.Stop) as consent_stop:
            setup.shared_consent(exp["commitment"])
        self.assertEqual(str(consent_stop.exception), "awaiting_setup_consent")
        setup.save("ready", True)
        setup.sync_steps()
        setup.release = release_dir
        setup.state = state_dir
        setup.record_review(self.start)
        setup.write(
            setup.root / "private-setup.json",
            json.dumps(dict(
                installer_info,
                service="https://service.example/install/v1/" + exp["releaseSourceHead"],
                draft=dict(
                    hostname=setup.c["hostname"],
                    serverIpv4=setup.c["serverIpv4"],
                    features=setup.c["features"],
                    comments=setup.c["shared"]["discussion"],
                ),
                unit=self.attended_unit,
                stage="pending",
            )),
            0o644,
        )

        live_pid = os.getpid()
        state_box = dict(
            agent="active",
            attended="active",
            web="inactive",
            boot="1" * 32,
            now=exp["nowSeconds"],
            attended_op="web2-service-" + "a" * 36,
            web_op="web2-service-" + "b" * 36,
            links=[],
        )
        write_live_service_lease(control_dir, site, state_box["attended_op"], state_box["boot"])

        units_info = {}

        def node_prefix(rel):
            return [NODE_BIN, "--import", str(TSX_LOADER)], LINUX

        def refresh_proc():
            prefix, linux = node_prefix(release_dir)
            agent_argv = [*prefix, str(linux / "web2-host-agent-cli.ts"), "--action", "serve",
                          "--config", str(host_cfg / "agent.json")]
            web_argv = [*prefix, str(linux / "web2-service-boot.ts"), fixture_info["installationFile"]]
            for name, st, pid, argv in (
                (agent_unit, state_box["agent"], 41, agent_argv),
                (self.attended_unit, state_box["attended"], live_pid if state_box["attended"] == "active" else 51, web_argv),
                (web_unit, state_box["web"], live_pid if state_box["web"] == "active" else 61, web_argv),
            ):
                live = st == "active"
                units_info[name] = dict(
                    Id=name, ActiveState=st, LoadState="loaded", User=service_user,
                    MainPID=str(pid if live else 0), Job="", NeedDaemonReload="no",
                    ExecStart="{ path=" + argv[0] + " ; argv[]=" + " ".join(argv) + " ; ignore_errors=no ; }",
                    ControlGroup="/system.slice/" + name if live else "",
                    FragmentPath=str(stock.system / name),
                    DropInPaths=str(stock.system / (web_unit + ".d/site.conf")) if name == web_unit else "",
                )
                grp = groups_dir / name
                grp.mkdir(parents=True, exist_ok=True)
                (grp / "cgroup.procs").write_text(str(pid) if live else "")
                pdir = proc_dir / str(pid)
                fds = pdir / "fd"
                fds.mkdir(parents=True, exist_ok=True)
                for link in fds.iterdir():
                    link.unlink()
                if not live:
                    continue
                (pdir / "exe").unlink(missing_ok=True)
                (pdir / "exe").symlink_to(argv[0])
                (pdir / "cmdline").write_bytes(("\0".join(argv) + "\0").encode())
                (pdir / "status").write_text("Uid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\n")
                if name != agent_unit:
                    for inode in (91, 92, 93):
                        (fds / str(inode)).symlink_to(f"socket:[{inode}]")
            rows = "header\n"
            if state_box["attended"] == "active" or state_box["web"] == "active":
                rows += "0: 0100007F:2255 peer 0A - - - 1000 - 91\n"
                rows += "1: 00000000:01BB peer 0A - - - 1000 - 92\n"
                rows += "2: 00000000:0050 peer 0A - - - 1000 - 93\n"
            (proc_dir / "net/tcp").write_text(rows)

        orig_run = cli.Host.run

        stock.setup_manager.proc = proc_dir
        stock.setup_manager.groups = groups_dir
        watcher_unit_state = dict(
            loaded=False,
            need_reload=True,
            enabled=False,
            active=False,
            exec_argv=None,
            pid=71,
        )

        def sync_watcher_proc():
            uname = stock.setup_manager.unit_name
            grp = groups_dir / uname
            grp.mkdir(parents=True, exist_ok=True)
            pid = watcher_unit_state["pid"]
            pdir = proc_dir / str(pid)
            pdir.mkdir(parents=True, exist_ok=True)
            if watcher_unit_state["active"] and watcher_unit_state["exec_argv"]:
                argv = watcher_unit_state["exec_argv"]
                (grp / "cgroup.procs").write_text(str(pid) + "\n")
                (pdir / "exe").unlink(missing_ok=True)
                (pdir / "exe").symlink_to(argv[0])
                (pdir / "cmdline").write_bytes(("\0".join(argv) + "\0").encode())
                uid, gid = str(os.geteuid()), str(os.getegid())
                (pdir / "status").write_text(f"Uid:\t{uid}\t{uid}\t{uid}\t{uid}\nGid:\t{gid}\t{gid}\t{gid}\t{gid}\n")
            else:
                (grp / "cgroup.procs").write_text("")

        def controlled_run(argv, *, user=False, allow=(0,), seconds=900, out=None, feed=None, heard=None):
            if user:
                script_name = next((os.path.basename(a) for a in argv if a.endswith(".ts")), "")
                if script_name == "web2-host-compose-cli.ts" and "funding" in argv:
                    return 0, json.dumps([dict(
                        name="publisher", address=exp["publisher"], minimumWei="100000000000000",
                        balanceWei="500000000000000", funded=True, chainId=6343,
                    )])
                # Execute REAL web2-setup-activation-cli.ts, web2-host-inspect-cli.ts, web2-managed-delivery-cli.ts!
                return orig_run(stock, argv, user=True, allow=allow, seconds=seconds, out=out, feed=feed, heard=heard)
            if argv == ["/usr/bin/systemctl", "daemon-reload"]:
                if stock.setup_manager.unit_path().is_file():
                    watcher_unit_state["loaded"] = True
                    watcher_unit_state["need_reload"] = False
                    watcher_unit_state["exec_argv"] = stock.setup_manager.expected_argv(stock.setup_manager.registered())
                return 0, ""
            if argv[:2] == ["/usr/bin/systemctl", "enable"]:
                if stock.setup_manager.unit_name in argv:
                    watcher_unit_state["enabled"] = True
                    if "--now" in argv:
                        watcher_unit_state["active"] = True
                        sync_watcher_proc()
                return 0, ""
            if argv == ["/usr/bin/systemctl", "start", stock.setup_manager.unit_name]:
                watcher_unit_state["active"] = True
                sync_watcher_proc()
                return 0, ""
            if argv[:2] == ["/usr/bin/systemctl", "show"] and argv[-1] == stock.setup_manager.unit_name:
                loaded = watcher_unit_state["loaded"]
                active = watcher_unit_state["active"]
                exec_argv = watcher_unit_state["exec_argv"]
                exec_str = (
                    "{ path=" + exec_argv[0] + " ; argv[]=" + " ".join(exec_argv) + " ; ignore_errors=no ; }"
                    if (loaded and exec_argv) else ""
                )
                rows = dict(
                    Id=stock.setup_manager.unit_name,
                    LoadState="loaded" if loaded else "not-found",
                    UnitFileState="enabled" if watcher_unit_state["enabled"] else ("disabled" if loaded else ""),
                    ActiveState="active" if active else "inactive",
                    NeedDaemonReload="no" if (loaded and not watcher_unit_state["need_reload"]) else "yes",
                    FragmentPath=str(stock.setup_manager.unit_path()) if loaded else "",
                    DropInPaths="",
                    User="root" if loaded else "",
                    Type="exec" if loaded else "",
                    ExecStart=exec_str,
                    MainPID=str(watcher_unit_state["pid"] if active else 0),
                    ControlGroup="/system.slice/" + stock.setup_manager.unit_name if active else "",
                    Job="",
                )
                return 0, "\n".join(f"{k}={v}" for k, v in rows.items()) + "\n"
            if argv == ["/usr/bin/systemctl", "is-enabled", web_unit]:
                return 1, "disabled"
            if argv[:3] == ["/usr/bin/systemctl", "show", "--all"]:
                return 0, "\n".join(k + "=" + v for k, v in units_info[argv[-1]].items())
            if argv == ["/usr/bin/systemctl", "show", "--property=ActiveState", self.attended_unit]:
                return 0, f"ActiveState={state_box['attended']}\n"
            if argv[:2] == ["/usr/bin/systemctl", "is-active"]:
                unit = argv[2]
                st = state_box["agent"] if unit == agent_unit else state_box["web"] if unit == web_unit else state_box["attended"]
                return (0 if st == "active" else 3), st + "\n"
            if argv == ["/usr/bin/systemctl", "kill", "--kill-whom=main", "--signal=SIGTERM", self.attended_unit]:
                state_box["attended"] = "inactive"
                clear_live_service_lease(control_dir)
                return 0, ""
            if argv == ["/usr/bin/systemctl", "start", web_unit]:
                state_box["web"] = "active"
                write_live_service_lease(control_dir, site, state_box["web_op"], state_box["boot"])
                return 0, ""
            raise AssertionError(f"unexpected root cmd: {argv}")

        # Patch ONLY external OS boundaries; NEVER override stock Host.verified,
        # Host.authority, Host.activation, Host.public, or Host.setup_manager!
        ca_crt, srv_crt, srv_key = make_tls_material(host_dir, hostname)
        stock.public_ca = ca_crt
        public_box = dict(health_status=200, profile_hash=fixture_info["profileHash"])

        class LocalSiteHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def _send_json(self, code, obj):
                payload = json.dumps(obj).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def do_GET(self):
                if self.path == "/.well-known/pirate-community.json":
                    self._send_json(200, fixture_info["communityConfig"])
                elif self.path == "/health":
                    if public_box["health_status"] != 200:
                        self._send_json(public_box["health_status"], {"error": "warming_up"})
                    else:
                        self._send_json(200, {
                            "schema": "pirate.community-application/1",
                            "planId": fixture_info["planId"],
                            "profileHash": public_box["profile_hash"],
                            "infrastructure": "provisioned",
                            "signIn": "available",
                        })
                elif self.path == "/api/public/community":
                    self._send_json(200, {
                        "communityId": exp["communityId"],
                        "name": fixture_info["communityConfig"]["app"]["label"],
                        "posts": [],
                    })
                elif self.path == "/api/feed":
                    self._send_json(200, {
                        "schema": "pirate.community-feed/1",
                        "communityId": exp["communityId"],
                        "posts": [],
                    })
                else:
                    self._send_json(404, {"error": "not_found"})

        https_srv = ThreadingHTTPServer(("127.0.0.1", 0), LocalSiteHandler)
        ssl_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ssl_ctx.load_cert_chain(certfile=str(srv_crt), keyfile=str(srv_key))
        https_srv.socket = ssl_ctx.wrap_socket(https_srv.socket, server_side=True)
        https_port = https_srv.server_address[1]
        https_thread = threading.Thread(target=https_srv.serve_forever, daemon=True)
        https_thread.start()

        nonce_dir = host_dir / "paired-nonces"
        nonce_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        proxy_payload = json.dumps({
            "installationId": site,
            "frontPort": 8789,
            "innerPort": free_port(),
            "nonceDir": str(nonce_dir),
        })
        proxy_proc = subprocess.Popen(
            [NODE_BIN, "--input-type=module", "-e", PAIRED_PROXY_RUNNER, proxy_payload],
            cwd=str(REPO_ROOT), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        ready_line = proxy_proc.stdout.readline()
        if not ready_line or json.loads(ready_line).get("ready") is not True:
            self.fail(f"startPairedOperator failed: {proxy_proc.stderr.read()}")

        stopped_flag = {"done": False}

        def stop_public_services():
            if stopped_flag["done"]:
                return
            stopped_flag["done"] = True
            try:
                proxy_proc.stdin.close()
            except OSError:
                pass
            try:
                proxy_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proxy_proc.kill()
                proxy_proc.wait()
            for stream in (proxy_proc.stdout, proxy_proc.stderr):
                try:
                    stream.close()
                except OSError:
                    pass
            https_srv.shutdown()
            https_srv.server_close()
            https_thread.join(timeout=5)

        self._stop_active_public = stop_public_services
        self.addCleanup(stop_public_services)

        orig_create_conn = socket.create_connection

        def loopback_only_connect(addr, *args, **kwargs):
            if addr == ("127.0.0.1", 443):
                return orig_create_conn(("127.0.0.1", https_port), *args, **kwargs)
            if addr == ("127.0.0.1", 8789):
                return orig_create_conn(("127.0.0.1", 8789), *args, **kwargs)
            raise AssertionError(f"ambient network connection refused: {addr}")

        self.enterContext(patch.object(socket, "create_connection", side_effect=loopback_only_connect))
        self.enterContext(patch.object(stock, "identity", lambda: {}))
        self.enterContext(patch.object(stock, "tools", node_prefix))
        self.enterContext(patch.object(stock, "run", controlled_run))
        self.enterContext(patch.object(stock, "boot_id", lambda: state_box["boot"]))
        self.enterContext(patch.object(stock, "clock", lambda: state_box["now"]))
        self.enterContext(patch.object(stock, "port_free", lambda port: state_box["attended"] != "active" and state_box["web"] != "active"))
        self.enterContext(patch.object(
            self.machine,
            "snapshot",
            lambda s: (refresh_proc(), self.orig_snapshot(s, proc_dir, groups_dir, lambda u: (1000, 1000)))[1],
        ))
        self.enterContext(patch.object(sys.modules["web2_host_setup_first_run"], "ROOT_UID", os.getuid()))
        self.enterContext(patch.object(cli.Setup, "state_owner", lambda self_s: site))
        self.enterContext(patch.object(cli.Setup, "owned", lambda self_s, adopt=True: None))
        # Arm real Supervisor + SystemdWatcherManager + watcher.json under real site_lock!
        with setup.site_lock():
            stock.arm_setup_start(setup, saved_compose, self.start.advance, self.start.reopen, self.machine.snapshot, self.local)

        return stock, setup, installer_info, state_box, control_dir, public_box

    def test_stock_host_confirmed_cutover_reboot_reopen_and_failure_gates(self):
        now_sec = int(time.time())
        hostname = "songs.watcher.example"
        out_dir = self.scratch / "fixture-confirmed"
        info = build_product_fixture(out_dir, "confirmed", hostname, now_sec)
        stock, _setup, installer_info, state_box, control_dir, public_box = self._wire_stock_host_harness(
            info, hostname=hostname, now_sec=now_sec,
        )

        # Confirm ZERO test-only JSON files exist anywhere in control/.
        self.assertFalse((control_dir / "activation-proof.json").exists())
        self.assertFalse((control_dir / "activation-authority.json").exists())

        watcher = self.cli.setup_watcher(stock)
        # 1. Transient 503 health warmup during cutover returns starting, then completes to permanent_ready!
        public_box["health_status"] = 503
        self.assertEqual(watcher.tick(), "starting")
        self.assertEqual(state_box["attended"], "inactive")
        self.assertEqual(state_box["web"], "active")
        public_box["health_status"] = 200
        self.assertEqual(watcher.tick(), "permanent_ready")

        # 1b. Mismatched profileHash on /health fails closed through stock Host.public -> readiness.public!
        good_profile = public_box["profile_hash"]
        try:
            public_box["profile_hash"] = "0x" + "f" * 64
            with self.assertRaisesRegex(self.cli.Stop, "public_readiness_unproved"):
                watcher.tick()
        finally:
            public_box["profile_hash"] = good_profile
        self.assertEqual(watcher.tick(), "permanent_ready")

        # 2. Simulate reboot: boot_id changes, web becomes inactive -> Watcher restarts web cleanly with identical binding!
        state_box["boot"] = "2" * 32
        state_box["web"] = "inactive"
        state_box["web_op"] = "web2-service-" + "c" * 36
        clear_live_service_lease(control_dir)
        self.assertEqual(watcher.tick(), "permanent_ready")
        self.assertEqual(state_box["web"], "active")

        # 3. Real start.reopen exercises stock Host.activation + Watcher.activation + start.activation post-reboot!
        orig_owner_request = self.local.owner_request

        def deliver_owner(program, request):
            program.RUN = stock.setup / "open"
            program.own = lambda path: path.mkdir(parents=True, exist_ok=True)
            program.write = lambda path, text, *args: path.write_text(text)

            def send(port):
                self.assertEqual(port, 8789)
                row = json.loads((program.RUN / info["expected"]["installationId"] / "request.json").read_bytes())
                state_box["links"].append(row)
                return dict(codeSha256=row["codeSha256"], localhost=True, expiresAt=(state_box["now"] + 60) * 1000)

            return orig_owner_request(program, request, send)

        with patch.object(self.local, "owner_request", deliver_owner):
            link = self.start.reopen(watcher.setup(), watcher, installer_info, "--resume")
        self.assertRegex(link, r"^http://localhost:8789/#[A-Za-z0-9_-]{43}$")
        self.assertEqual(len(state_box["links"]), 1)

        # 4. Stale applied receipt fails closed through stock Host.activation -> Watcher.tick!
        applied_path = Path(info["stateDir"]) / "plans/web2-publishing-activation-applied.json"
        good_applied = applied_path.read_text(encoding="utf-8")
        try:
            stale = json.loads(good_applied)
            stale["activationDigest"] = "f" * 64
            applied_path.write_text(json.dumps(stale, sort_keys=True, separators=(",", ":")) + "\n")
            with self.assertRaises(self.cli.Stop):
                watcher.tick()
        finally:
            applied_path.write_text(good_applied, encoding="utf-8")

        # 5. Absent receipt.json fails closed!
        receipt_path = Path(info["firstGrantDir"]) / "receipt.json"
        good_receipt = receipt_path.read_text(encoding="utf-8")
        try:
            receipt_path.unlink()
            with self.assertRaises(self.cli.Stop):
                watcher.tick()
        finally:
            receipt_path.write_text(good_receipt, encoding="utf-8")
            receipt_path.chmod(0o600)

        # 6. Absent .attended-proof fails closed!
        proof_path = Path(info["managedInputsFile"] + ".attended-proof")
        good_proof = proof_path.read_text(encoding="utf-8")
        try:
            proof_path.unlink()
            with self.assertRaises(self.cli.Stop):
                watcher.tick()
        finally:
            proof_path.write_text(good_proof, encoding="utf-8")
            proof_path.chmod(0o600)

        # 7. Substituted web2-original.json (tampered signature) fails closed!
        orig_plan_path = Path(info["stateDir"]) / "plans/web2-original.json"
        good_plan = orig_plan_path.read_text(encoding="utf-8")
        try:
            tampered = json.loads(good_plan)
            tampered["signature"] = "A" * len(tampered["signature"])
            orig_plan_path.write_text(json.dumps(tampered, sort_keys=True, separators=(",", ":")) + "\n")
            with self.assertRaises(self.cli.Stop):
                watcher.tick()
        finally:
            orig_plan_path.write_text(good_plan, encoding="utf-8")

        # 8. Expired grant fails closed!
        old_now = state_box["now"]
        try:
            state_box["now"] = now_sec + 10 * 365 * 86400 + 100
            with self.assertRaises(self.cli.Stop):
                watcher.tick()
        finally:
            state_box["now"] = old_now

        # 9. Clean recovery once valid records and clock are restored.
        self.assertEqual(watcher.tick(), "permanent_ready")

    def test_stock_host_pending_stages_and_ignores_bogus_control_json(self):
        now_sec = int(time.time())
        # 1. Pre-registration stays confirmation_required even if bogus control/activation-*.json files are planted!
        pre_dir = self.scratch / "fixture-pre"
        pre_info = build_product_fixture(pre_dir, "pre_registration", "pre.watcher.example", now_sec)
        stock_pre, _s1, _i1, _sb1, ctrl_pre, _pb1 = self._wire_stock_host_harness(
            pre_info, hostname="pre.watcher.example", now_sec=now_sec,
        )
        (ctrl_pre / "activation-authority.json").write_text(json.dumps({"pending": False, "fake": True}))
        (ctrl_pre / "activation-authority.json").chmod(0o600)
        (ctrl_pre / "activation-proof.json").write_text(json.dumps({"receiverPath": "/tmp/a", "packetPath": "/tmp/b", "proof": {}}))
        (ctrl_pre / "activation-proof.json").chmod(0o600)
        watcher_pre = self.cli.setup_watcher(stock_pre)
        self.assertEqual(watcher_pre.tick(), "confirmation_required")

        # 2. Restarting stage stays activation_pending (never cuts over early).
        rest_dir = self.scratch / "fixture-restarting"
        rest_info = build_product_fixture(rest_dir, "restarting", "rest.watcher.example", now_sec)
        stock_rest, _s2, _i2, sb_rest, _ctrl_rest, _pb2 = self._wire_stock_host_harness(
            rest_info, hostname="rest.watcher.example", now_sec=now_sec,
        )
        watcher_rest = self.cli.setup_watcher(stock_rest)
        self.assertEqual(watcher_rest.tick(), "activation_pending")
        self.assertEqual(sb_rest["attended"], "active")
        self.assertEqual(sb_rest["web"], "inactive")


if __name__ == "__main__":
    unittest.main()
