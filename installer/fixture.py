"""Disposable six-file shipment for the real offline receiver. Never deploy."""
from hashlib import sha256
import io
import json
from pathlib import Path
import tarfile

LINUX = Path(__file__).resolve().parents[1] / "deploy/linux"
HEAD = "a" * 40
RECEIVER = "web2-release-shipment-cli.py"
SETUP = "source/deploy/linux/web2-host-setup-cli.py"
SERVICE = (b'{"schema":"pirate.vps-service-interface/1","publishing":"pirate-managed-web2/1",'
           b'"recognition":"pirate.recognition-collector/1"}\n')


def digest(data):
    return sha256(data).hexdigest()


def encode(data):
    return json.dumps(data, sort_keys=True, separators=(",", ":")).encode()


def archive(entries):
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w", format=tarfile.GNU_FORMAT) as tar:
        for name, (data, mode) in entries.items():
            member = tarfile.TarInfo(name)
            member.mode = mode
            if data is None:
                member.type = tarfile.DIRTYPE
            member.size = len(data or b"")
            tar.addfile(member, io.BytesIO(data or b""))
    return output.getvalue()


def shipment(setup, interface=SERVICE, qualified=True):
    root, plan = "/srv/pirate/releases/" + HEAD[:8], "/var/lib/pirate/community/plans"
    loader = "toolchain/node_modules/tsx/dist/loader.mjs"
    files = {name: b"inert" for name in (
        "toolchain/node", loader, "toolchain/ca-certificates.crt", "workerd", "full-launch.mjs",
        "source/backend.ts", "source/deploy/linux/web2-service.ts", "source/deploy/linux/web2-service-boot.ts",
        "source/package-lock.json", "migration-plan.json", "source/deploy/linux/web2-host-setup/base.py")}
    files.update({SETUP: setup, "service-interface.json": interface})
    modes, entries = {}, {}
    for name, data in files.items():
        path = Path("release") / name
        for parent in reversed(path.parents[:-1]):
            entries[str(parent)] = (None, 0o555)
        mode = 0o400 if name == "source/backend.ts" else 0o555 if name in ("toolchain/node", "workerd") else 0o444
        modes[name] = format(mode, "04o")
        entries[str(path)] = (data, mode)
    primary = archive(entries)
    files = {name: digest(data) for name, data in files.items()}
    sources = {name[7:]: pin for name, pin in files.items() if name.startswith("source/")}
    config = encode(dict(os="linux", architecture="amd64", config=dict(
        User="1000:1000", Entrypoint=[root + "/toolchain/node"],
        Cmd=[root + "/full-launch.mjs", plan + "/web2-launch.json"])))
    image = archive({"config.json": (config, 0o444), "layer.tar": (b"inert", 0o444),
                     "manifest.json": (encode([dict(Config="config.json", Layers=["layer.tar"])]), 0o444)})
    identity = dict(sourceHead=HEAD, sourceTree="b"*40, artifactDigest="0x"+digest(encode(files)),
                    sourceDigest="0x"+digest(encode(sources)))
    oci = dict(executed=True, mode="build-and-smoke", caSmokePassed=qualified, uid=1000, gid=1000,
               qualification="OCI_BUILD_AND_CA_SMOKE_PASSED", installedReleasePath=root,
               planDirectory=plan, imageId="sha256:"+digest(config))
    pair = dict(normalizedBuildInputsIdentical=True, archiveBytesIdentical=True, fileCount=len(files),
                primaryArchiveSha256=digest(primary), pairedArchiveSha256=digest(primary))
    manifest = dict(schema="pirate.linux-web2-release-build-manifest/1", profile="web2-first-song/1",
                    **identity, oci=oci, reproducibleBuild=pair, fileModesDigest=digest(encode(modes)),
                    migrationPlanSha256=files["migration-plan.json"], lockfiles=dict(root=files["source/package-lock.json"]))
    body = dict(schema="pirate.linux-web2-bootstrap-release/1", **identity, root=root, sourceRoot=root+"/source",
                imageId=oci["imageId"], files=files, sourceHashes=sources, execution=dict(
                    node="toolchain/node", nodeSha256=files["toolchain/node"], nodeVersion="v24.18.1",
                    loader=loader, tsxVersion="4.20.6", backend="source/backend.ts"))
    assets = {RECEIVER: (LINUX / RECEIVER).read_bytes(), "release-primary.tar": primary,
              "image.tar": image, "release-build-manifest.json": encode(manifest), "bootstrap-body.json": encode(body)}
    assets["shipment.json"] = encode(dict(schema="pirate.web2-release-shipment/1",
        files={name: dict(size=len(data), sha256=digest(data)) for name, data in assets.items()}))
    return assets


# Supply facts about a disposable VPS, without changing the actual machine.
HOST = b"""
import platform, subprocess, os, pathlib, shutil, types
platform.freedesktop_os_release = lambda: dict(ID='ubuntu', VERSION_ID=os.environ.get('OS_VERSION','24.04'))
platform.machine = lambda: 'x86_64'
is_dir = pathlib.Path.is_dir
pathlib.Path.is_dir = lambda p: str(p) == '/run/systemd/system' or is_dir(p)
if os.environ.get('ROOT_ONLY'):
    os.getuid = os.geteuid = lambda: 0
shutil.disk_usage = lambda path: types.SimpleNamespace(free=int(os.environ.get("FREE_GIB", "30")) * 1024**3)
read = pathlib.Path.read_text
def read_table(path, *args, **kw):
    text = read(path, *args, **kw)
    if str(path) in ('/proc/net/tcp','/proc/net/tcp6'):
        rows = text.splitlines()
        rows[1:] = [r for r in rows[1:] if r.split()[1][-4:] not in ('0050', '01BB')]
        # The private fixture page already exists in the harness. It becomes
        # visible on the simulated VPS only once the launcher has started.
        if not (pathlib.Path.home() / 'started').exists():
            rows[1:] = [row for row in rows[1:] if row.split()[1][-4:] != '2255']
        if str(path) == '/proc/net/tcp':
            for pair in os.environ.get('BUSY', '').split():
                port, inode = pair.split(':')
                rows.append(f'0: 00000000:{int(port):04X} 00000000:0000 0A 0 0 0 0 0 {inode}')
        return chr(10).join(rows)
    return text
pathlib.Path.read_text = read_table
check = subprocess.check_output
def facts(cmd, **kw):
    if cmd[0] == '/usr/bin/timedatectl':
        if os.environ.get('CLOCK_WAIT'):
            return 'NTPSynchronized=no'
        return 'NTPSynchronized=yes\\nLocalRTC=no\\n'
    return check(cmd, **kw)
subprocess.check_output = facts
"""

LAUNCH = b"""
import json, pathlib, os, sys
flag, folder, pin, service, *mode = sys.argv[1:]
assert service.startswith('https://localhost:') and service.endswith('/install/v1/' + 'a'*40)
assert (pathlib.Path(folder) / 'shipment.json').is_file()
assert (pathlib.Path(__file__).parent / 'web2-host-setup/base.py').read_bytes() == b'inert'
root = pathlib.Path.home()
# A separate host journal simulates the privileged launcher's evidence.
journal = root / 'journal'
if flag == '--private-setup-status':
    print(journal.read_text() if journal.exists() else json.dumps(dict(state='new')))
    sys.exit()
assert flag == '--private-setup'
if journal.exists():
    assert mode in (['--resume', 'site-1'], ['--inspect', 'site-1'])
else:
    assert not mode
    journal.write_text(json.dumps(dict(state='resume', uid=os.getuid(), installationId='site-1',
                                       shipmentSha256=pin, listeners=[])))
with (root / 'mode').open('a') as record:
    record.write((mode[0] if mode else 'new') + '\\n')
with (root / 'started').open('a') as log:
    log.write(pin + '\\n')
if os.environ.get('CONFLICT'):
    print(json.dumps(dict(error='pending_operation_conflict', detail='private-diagnostic')), file=sys.stderr)
    sys.exit(1)
print('private-diagnostic', file=sys.stderr)
if mode and not os.environ.get('STALE'):
    link = root / 'link'
    link.write_text(link.read_text().split('#')[0] + '#' + 'z'*43)
    (root / 'paired').unlink(missing_ok=True)
if os.environ.get('STOP'):
    sys.exit(3)
print((root / 'link').read_text())
"""
