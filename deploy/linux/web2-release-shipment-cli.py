#!/usr/bin/env python3
"""Standalone offline receiver. Pin this file before invoking python3 -I -B.
No engine, checkout, installed interpreter, archive code or issuer is invoked.
"""
import contextlib
import ctypes
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import sys
import tarfile
import tempfile
import time

MIB = 1024 ** 2
LIMIT = 16 * MIB
TAR_LIMIT = 32 * 1024 ** 3
MANIFEST = "release-build-manifest.json"
BOOT = "bootstrap-body.json"
ARCHIVE = "release-primary.tar"
IMAGE = "image.tar"
CLI = "web2-release-shipment-cli.py"
MARKER, MARKER_SCHEMA = ".pirate-stage-marker.json", "pirate.stage-marker/1"
STAGE_PREFIX, STAGE_KIND = ".shipment-", "release-shipment"
NAMES = {MANIFEST, BOOT, ARCHIVE, IMAGE, CLI}
BEE = "bee-2.8.5-linux-amd64"
BEE_PIN = "a2a5ab6245100e08fdfaa56d2f75a38b07cb286e5ff3d7fd5143775c48e3bedd"
OCI_INDEX = "application/vnd.oci.image.index.v1+json"
OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json"
OCI_CONFIG = "application/vnd.oci.image.config.v1+json"
OCI_LAYER = "application/vnd.oci.image.layer.v1.tar"
SNAPSHOTTER_TYPE = "io.containerd.snapshotter.v1"
DIGEST_RE = re.compile("sha256:[0-9a-f]{64}")
INSPECT_BASE = {"Id", "Os", "Architecture", "User", "Entrypoint", "Cmd"}
# The only codes a refusal may print. Each is a literal at a require() call.
SAFE_CODES = frozenset("""
    archive_end_invalid bee_digest_mismatch bee_install_changed bee_inventory bee_policy_mismatch
    bee_promotion_refused bee_shipment_changed bee_shipment_missing bootstrap_mismatch build_unqualified
    checkout_refused checksum_mismatch configuration_mount_missing destination_exists directory_changed
    directory_invalid docker_store_mode_ambiguous file_changed file_invalid file_unexpected
    filesystem_sync_unsupported image_config_mismatch image_id_mismatch image_index_mismatch
    image_layer_digest_mismatch image_layout_invalid image_member_invalid image_rootfs_invalid
    image_tag_refused import_already_running inspect_mismatch member_invalid member_order_invalid non_root_required
    oci_binding_conflict oci_binding_readback_mismatch owner_changed pair_mismatch path_invalid pin_mismatch
    promotion_refused release_bytes_mismatch release_map_mismatch resource_dir_invalid resource_dir_required
    runtime_mount_invalid runtime_mount_missing runtime_path_invalid shipment_incomplete shipment_invalid
    target_image_mismatch target_paths_mismatch target_port_mismatch tree_bytes_mismatch tree_incomplete
""".split())


TIMES = []


@contextlib.contextmanager
def part(name):
    """Note how long a part took. A part that fails is not noted."""
    began = time.monotonic()
    yield
    TIMES.append((name, round((time.monotonic() - began) * 1000)))


def report_times():
    """After the receipt, and only for setup's own actions. A refusal prints
    nothing but itself, and a lost report never changes the result."""
    if TIMES and sys.argv[1:2] in (["import"], ["check"]):
        try:
            os.write(2, "".join('{"part":"%s","elapsedMs":%d}\n' % row for row in TIMES).encode())
        except OSError:
            pass


class Refused(ValueError):
    """A failed require(). Other exceptions can carry paths or input text."""


def same(actual, expected):
    if type(actual) is not type(expected):
        return False
    if type(actual) is dict:
        return actual.keys() == expected.keys() and all(same(actual[k], v) for k, v in expected.items())
    if type(actual) is list:
        return len(actual) == len(expected) and all(same(a, b) for a, b in zip(actual, expected))
    return actual == expected


def classify_store_mode(driver, driver_status):
    require(type(driver) is str and len(driver) > 0, "docker_store_mode_ambiguous")
    driver_types = []
    if driver_status is not None:
        require(type(driver_status) is list, "docker_store_mode_ambiguous")
        for pair in driver_status:
            require(type(pair) is list and len(pair) == 2
                    and type(pair[0]) is str and type(pair[1]) is str, "docker_store_mode_ambiguous")
            if pair[0] == "driver-type":
                driver_types.append(pair[1])
    if driver_types:
        require(driver == "overlayfs" and all(t == SNAPSHOTTER_TYPE for t in driver_types),
                "docker_store_mode_ambiguous")
        return "containerd-snapshotter"
    require(driver == "overlay2", "docker_store_mode_ambiguous")
    return "classic"


def require(condition, code="shipment_invalid"):
    if not condition:
        raise Refused(code)


def unique(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs))
    return obj


def parse(raw):
    return json.loads(raw.decode("utf-8"), object_pairs_hook=unique)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def map_digest(mapping):
    # profile-canonical.ts sorts strings by JavaScript UTF-16 code units.
    keys = sorted(mapping, key=lambda key: key.encode("utf-16-be"))
    data = json.dumps({k: mapping[k] for k in keys}, ensure_ascii=False, separators=(",", ":"))
    return digest(data.encode())


def canonical(raw):
    p = Path(raw)
    require(p.is_absolute() and str(p) == raw and p.resolve() == p and p != Path("/"), "path_invalid")
    return p


def private_dir(path):
    info = path.lstat()
    require(path.resolve(strict=True) == path and info.st_uid == os.geteuid()
            and stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o700, "directory_invalid")


def checked(path, mode=0o600, limit=LIMIT):
    s = path.lstat()
    require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and s.st_uid == os.geteuid()
            and stat.S_IMODE(s.st_mode) == mode and s.st_size <= limit, "file_invalid")
    f = os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb")
    require(os.path.samestat(s, os.fstat(f.fileno())), "file_changed")
    return f


def pinned_json(path, pin):
    private_dir(path.parent)
    with checked(path) as f:
        raw = f.read()
    require(digest(raw) == pin, "pin_mismatch")
    return parse(raw)


def transfer(stream, target=None):
    h = hashlib.sha256()
    while chunk := stream.read(MIB):
        h.update(chunk)
        if target is not None:
            target.write(chunk)
    return h.hexdigest()


def safe(name):
    require(name and all(part not in ("", ".", "..", ".git") for part in name.split("/"))
            and "\\" not in name and not re.search(r"[\x00-\x1f\x7f]", name), "member_invalid")


def image_metadata(archive, expected):
    # Read Docker save's single manifest and config, never unpack layers.
    members = {}
    for entry in archive:
        safe(entry.name)
        require(len(members) < 10000 and entry.name not in members
                and (entry.isdir() or entry.type in (tarfile.REGTYPE, tarfile.AREGTYPE))
                and not entry.sparse, "image_member_invalid")
        members[entry.name] = entry

    def read(name):
        entry = members[name]
        require(entry.isfile() and entry.size <= LIMIT)
        return archive.extractfile(entry).read()

    row, = parse(read("manifest.json"))
    require(row.get("RepoTags") in (None, []) and row["Layers"] and
            all(members[name].isfile() for name in row["Layers"]), "image_layout_invalid")
    raw = read(row["Config"])
    require("sha256:" + digest(raw) == expected["Id"], "image_id_mismatch")
    image = parse(raw)
    require(image["os"] == "linux" and image["architecture"] == "amd64" and
            all(same(image["config"][k], expected[k]) for k in ("User", "Entrypoint", "Cmd")), "image_config_mismatch")
    root_fs_layers = None
    if "rootfs" in image:
        rootfs = image["rootfs"]
        require(type(rootfs) is dict and set(rootfs) == {"type", "diff_ids"} and rootfs["type"] == "layers"
                and type(rootfs["diff_ids"]) is list and len(rootfs["diff_ids"]) > 0
                and all(type(d) is str and DIGEST_RE.fullmatch(d) for d in rootfs["diff_ids"]), "image_rootfs_invalid")
        root_fs_layers = rootfs["diff_ids"]
    derived = None
    if "index.json" in members:
        require("oci-layout" in members and same(parse(read("oci-layout")), {"imageLayoutVersion": "1.0.0"})
                and root_fs_layers is not None, "image_index_mismatch")
        index = parse(read("index.json"))
        require(type(index) is dict and same(index.get("schemaVersion"), 2)
                and index.get("mediaType") == OCI_INDEX and type(index.get("manifests")) is list
                and len(index["manifests"]) == 1, "image_index_mismatch")
        item = index["manifests"][0]
        require(type(item) is dict, "image_index_mismatch")
        annotations = item.get("annotations")
        require(annotations is None or (type(annotations) is dict and not {
            "org.opencontainers.image.ref.name", "io.containerd.image.name"}.intersection(annotations)),
            "image_tag_refused")
        ref = item.get("digest")
        require(item.get("mediaType") == OCI_MANIFEST and type(ref) is str and DIGEST_RE.fullmatch(ref)
                and type(item.get("size")) is int and item["size"] > 0, "image_index_mismatch")
        payload = read("blobs/sha256/" + ref[7:])
        require("sha256:" + digest(payload) == ref and len(payload) == item["size"], "image_index_mismatch")
        manifest = parse(payload)
        require(type(manifest) is dict and set(manifest) == {"schemaVersion", "mediaType", "config", "layers"}
                and same(manifest["schemaVersion"], 2) and manifest["mediaType"] == OCI_MANIFEST
                and same(manifest["config"], {"mediaType": OCI_CONFIG, "digest": expected["Id"], "size": len(raw)}),
                "image_index_mismatch")
        layers = manifest["layers"]
        require(type(layers) is list and len(layers) == len(root_fs_layers), "image_index_mismatch")
        layer_paths = []
        for layer, diff_id in zip(layers, root_fs_layers):
            require(type(layer) is dict and set(layer) == {"mediaType", "digest", "size"}
                    and layer["mediaType"] == OCI_LAYER and layer["digest"] == diff_id
                    and type(layer["size"]) is int and layer["size"] > 0, "image_index_mismatch")
            path = "blobs/sha256/" + diff_id[7:]
            require(path in members and members[path].isfile() and members[path].size == layer["size"],
                    "image_index_mismatch")
            with archive.extractfile(members[path]) as src:
                require("sha256:" + transfer(src) == diff_id, "image_layer_digest_mismatch")
            layer_paths.append(path)
        require(row["Config"] == "blobs/sha256/" + expected["Id"][7:] and row["Layers"] == layer_paths,
                "image_index_mismatch")
        binding = {
            "schema": "pirate.docker-oci-image-binding/1",
            "configDigest": expected["Id"],
            "configSize": len(raw),
            "configJson": raw.decode("utf-8"),
            "manifestDigest": ref,
            "manifestMediaType": OCI_MANIFEST,
            "manifestSize": len(payload),
            "manifestJson": payload.decode("utf-8"),
            "os": "linux",
            "architecture": "amd64",
            "user": expected["User"],
            "entrypoint": expected["Entrypoint"],
            "cmd": expected["Cmd"],
            "rootFsLayers": root_fs_layers,
        }
        derived = {"digest": ref, "mediaType": OCI_MANIFEST, "size": len(payload),
                   "rootFsLayers": root_fs_layers, "configSize": len(raw), "binding": binding}
    return {"configDigest": expected["Id"], "configSize": len(raw),
            "rootFsLayers": root_fs_layers, "derivedManifest": derived}


def verify_inspect(observed, expected, image_meta):
    require(type(observed) is dict, "inspect_mismatch")
    if observed.keys() == INSPECT_BASE:
        require(same(observed, expected), "inspect_mismatch")
        return "classic"
    require(INSPECT_BASE | {"Driver"} <= observed.keys() <= INSPECT_BASE | {"Driver", "DriverStatus", "Descriptor", "RootFS"},
            "inspect_mismatch")
    store_mode = classify_store_mode(observed["Driver"], observed.get("DriverStatus"))
    require(all(same(observed[k], expected[k]) for k in ("Os", "Architecture", "User", "Entrypoint", "Cmd")),
            "inspect_mismatch")
    if store_mode == "classic":
        require(observed["Id"] == expected["Id"] and observed.get("Descriptor") is None, "inspect_mismatch")
        if "RootFS" in observed:
            require(image_meta["rootFsLayers"] is not None
                    and same(observed["RootFS"], {"Type": "layers", "Layers": image_meta["rootFsLayers"]}),
                    "inspect_mismatch")
        return "classic"
    derived = image_meta["derivedManifest"]
    require(derived is not None and observed["Id"] == derived["digest"]
            and "Descriptor" in observed and same(observed["Descriptor"], {
                "mediaType": OCI_MANIFEST, "digest": derived["digest"], "size": derived["size"],
            })
            and "RootFS" in observed and same(observed["RootFS"], {
                "Type": "layers", "Layers": derived["rootFsLayers"],
            }), "inspect_mismatch")
    return "containerd-snapshotter"


def identities(m, body):
    pair, oci = m["reproducibleBuild"], m["oci"]
    require(m["schema"] == "pirate.linux-web2-release-build-manifest/1" and m["profile"] == "web2-first-song/1"
            and pair["normalizedBuildInputsIdentical"] is True and pair["archiveBytesIdentical"] is True
            and oci["executed"] is True and oci["mode"] == "build-and-smoke" and oci["caSmokePassed"] is True
            and oci["qualification"] == "OCI_BUILD_AND_CA_SMOKE_PASSED" and (oci["uid"], oci["gid"]) == (1000, 1000),
            "build_unqualified")
    root, plan = oci["installedReleasePath"], oci["planDirectory"]
    for path in (root, plan):
        require(re.fullmatch("/[a-zA-Z0-9_-]+(?:/[a-zA-Z0-9_-]+)*", path))
    require(root != plan and Path(root) not in Path(plan).parents and Path(plan) not in Path(root).parents)
    files = body["files"]
    require(len(files) == pair["fileCount"] and 0 < len(files) <= 200000)
    for path in files:
        safe(path)
        require(not path.startswith("node_modules/") and re.fullmatch("[0-9a-f]{64}", files[path]))
    sources = {p[7:]: h for p, h in files.items() if p.startswith("source/") and "node_modules" not in p.split("/")}
    execution = {"node": "toolchain/node", "nodeSha256": files["toolchain/node"], "nodeVersion": "v24.18.1",
                 "loader": "toolchain/node_modules/tsx/dist/loader.mjs", "tsxVersion": "4.20.6", "backend": "source/backend.ts"}
    require(all(p in files for p in (execution["loader"], execution["backend"], "source/deploy/linux/web2-service-boot.ts",
                                     "source/deploy/linux/web2-service.ts", "full-launch.mjs", "workerd", "toolchain/ca-certificates.crt")))
    require(body == {"schema": "pirate.linux-web2-bootstrap-release/1", "root": root, "sourceRoot": root + "/source",
                     "sourceHead": m["sourceHead"], "sourceTree": m["sourceTree"], "imageId": oci["imageId"],
                     "execution": execution, "files": files, "sourceHashes": sources,
                     "artifactDigest": "0x" + map_digest(files), "sourceDigest": "0x" + map_digest(sources)}
            and body["artifactDigest"] == m["artifactDigest"] and body["sourceDigest"] == m["sourceDigest"]
            and files["migration-plan.json"] == m["migrationPlanSha256"]
            and files["source/package-lock.json"] == m["lockfiles"]["root"], "bootstrap_mismatch")
    return {"Id": oci["imageId"], "Os": "linux", "Architecture": "amd64", "User": "1000:1000",
            "Entrypoint": [root + "/toolchain/node"], "Cmd": [root + "/full-launch.mjs", plan + "/web2-launch.json"]}


def verify(inbox, pin):
    private_dir(inbox)
    index = pinned_json(inbox / "shipment.json", pin)
    bee = index["schema"] == "pirate.web2-release-shipment/2"
    require((bee or index["schema"] == "pirate.web2-release-shipment/1") and set(index) == {"schema", "files"})
    files = index["files"]
    names = NAMES | {BEE} if bee else NAMES
    require(set(files) == names and {p.name for p in inbox.iterdir()} == names | {"shipment.json"}, "shipment_incomplete")
    if bee:
        with checked(inbox / BEE, 0o400, 96 * MIB) as f:
            require(files[BEE] == {"size": os.fstat(f.fileno()).st_size, "sha256": BEE_PIN}
                    and transfer(f) == BEE_PIN, "bee_digest_mismatch")
    with part("hash_files"):
        for name in sorted(NAMES):
            with checked(inbox / name, limit=TAR_LIMIT if name in (IMAGE, ARCHIVE) else LIMIT) as f:
                require(files[name] == {"size": os.fstat(f.fileno()).st_size, "sha256": transfer(f)}, "checksum_mismatch")
    m = pinned_json(inbox / MANIFEST, files[MANIFEST]["sha256"])
    body = pinned_json(inbox / BOOT, files[BOOT]["sha256"])
    pair = m["reproducibleBuild"]
    require(files[ARCHIVE]["sha256"] == pair["primaryArchiveSha256"] == pair["pairedArchiveSha256"], "pair_mismatch")
    expected = identities(m, body)
    with part("hash_layers"), checked(inbox / IMAGE, limit=TAR_LIMIT) as f, tarfile.open(fileobj=f, mode="r:") as archive:
        image_meta = image_metadata(archive, expected)
    return m, body, expected, files, image_meta


def target(cfg, body, plan, expected):
    p = cfg["bindingPolicyBody"]
    g = p["graph"]
    root = body["root"]
    require(cfg["schema"] == "pirate.linux-web2-host-provision/1" and cfg["bootstrapBody"] == body
            and p["schema"] == "pirate.web2-runtime-binding-policy/1" and p["generation"] == 1
            and cfg["installationId"] == p["installationId"] == p["target"]["installationId"] == g["installationId"]
            and p["bootstrapArtifactDigest"] == body["artifactDigest"] and p["bootstrapSourceDigest"] == body["sourceDigest"]
            and g["releaseRoot"] == root and g["schemaPath"] == root + "/workerd.capnp"
            and g["migrationPlanFile"] == root + "/migration-plan.json" and plan == cfg["directories"]["bindingDirectory"]
            == p["bindingDirectory"] == g["stateRoots"]["configuration"], "target_paths_mismatch")
    app, = [c for c in p["target"]["containers"] if c["key"] == "application" or "application" in c["roles"]]
    require("application" in app["roles"] and app["imageId"] == expected["Id"] and app["user"] == expected["User"]
            and app["argv"] == expected["Entrypoint"] + expected["Cmd"], "target_image_mismatch")
    # web2-launch.ts reads both web2-launch.json and web2-original.json
    # from the same configuration directory. Reject overlapping mounts.
    runtime = canonical(p["nativeRuntimeDirectory"])
    roots = p["target"]["allowedWritableRoots"]
    require(str(runtime) == cfg["directories"]["nativeRuntimeDirectory"]
            and str(runtime).startswith("/run/") and "," not in str(runtime)
            and isinstance(roots, list) and any(runtime.is_relative_to(canonical(r)) for r in roots),
            "runtime_path_invalid")
    mounted = runtime_mounted = False
    for mount in app["mounts"]:
        dest = Path(mount["target"])
        require(dest.anchor == "/" and str(dest) == mount["target"] and ".." not in dest.parts)
        if dest.is_relative_to(runtime) or runtime.is_relative_to(dest):
            require(not runtime_mounted and dest == runtime and mount["source"] == str(runtime)
                    and mount["readOnly"] is False, "runtime_mount_invalid")
            runtime_mounted = True
        if dest.is_relative_to(root) or Path(root).is_relative_to(dest):
            require(str(dest) == mount["source"] == root and mount["readOnly"] is True)
        if dest.is_relative_to(plan) or Path(plan).is_relative_to(dest):
            require(not mounted and str(dest) == mount["source"] == plan and mount["readOnly"] is True)
            mounted = True
    require(mounted, "configuration_mount_missing")
    require(runtime_mounted, "runtime_mount_missing")
    port, = app["ports"]
    require(port["ip"] == "127.0.0.1" and all(type(n) is int and 0 < n <= 65535 for n in (port["host"], port["container"]))
            and p["ingress"]["upstream"] == "https://127.0.0.1:" + str(port["host"])
            and g["listenAddress"] in ("*:" + str(port["container"]), "0.0.0.0:" + str(port["container"])),
            "target_port_mismatch")


def sync_dir(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def open_sync_target(stage):
    # Since Linux 5.8 syncfs(2) reports earlier writeback failures, reliably only
    # on a descriptor opened before them. Open before the first write.
    release = re.match(r"(\d+)\.(\d+)", os.uname().release)
    require(release and tuple(map(int, release.groups())) >= (5, 8), "filesystem_sync_unsupported")
    return os.open(stage, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)


def sync_filesystem(fd, stage):
    require(os.path.samestat(os.fstat(fd), stage.lstat()), "directory_changed")
    # A missing symbol raises. Never fall back to an unchecked sync.
    if ctypes.CDLL(None, use_errno=True).syncfs(fd) != 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def mark_stage(stage):
    """Say in the folder itself that this program made it and may remove it."""
    body = {"schema": MARKER_SCHEMA, "kind": STAGE_KIND, "directory": stage.name, "owner": os.geteuid(),
            "pid": os.getpid(), "createdAt": int(time.time())}
    fd = os.open(stage / MARKER, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(json.dumps(body).encode() + b"\n")


def stage_marked(path):
    """Anything unexpected means the folder is not ours. No link is followed."""
    try:
        folder = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        return False
    try:
        fd = os.open(MARKER, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
        with os.fdopen(fd, "rb") as f:
            info = os.fstat(fd)
            if not (stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() == os.fstat(folder).st_uid
                    and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == 0o600 and info.st_size <= 1024):
                return False
            row = parse(f.read(1024))
    except (OSError, ValueError):
        return False
    finally:
        os.close(folder)
    return (type(row) is dict and set(row) == {"schema", "kind", "directory", "owner", "pid", "createdAt"}
            and (row["schema"], row["kind"], row["directory"]) == (MARKER_SCHEMA, STAGE_KIND, path.name)
            and row["owner"] == os.geteuid() and type(row["pid"]) is int and type(row["createdAt"]) is int)


def remove_stage(path):
    # Sealed folders are read-only. fwalk enters no link.
    for _, _, _, fd in os.fwalk(path):
        os.chmod(".", 0o700, dir_fd=fd)
    # The marker goes last, so an interrupted removal can be finished later.
    for child in sorted(path.iterdir(), key=lambda p: p.name == MARKER):
        if child.is_dir() and not child.is_symlink():
            shutil.rmtree(child)
        else:
            child.unlink()
    path.rmdir()


def clear_stages(parent):
    """Call only with the import lock, when no stage here can be in use."""
    for name in sorted(os.listdir(parent)):
        if name.startswith(STAGE_PREFIX) and stage_marked(parent / name):
            remove_stage(parent / name)


def lock_imports(parent):
    # On the folder itself, so no lock file appears beside the releases.
    fd = os.open(parent, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        held = True
    except BlockingIOError:
        held = False
    if not held:
        os.close(fd)
    require(held, "import_already_running")
    return fd


def release_tar(path, files, modes_digest, stage=None):
    # A single parser for preflight and materialization. Never honor owner,
    # links, sparse files, extended attributes or an archive-selected destination.
    dirs, modes = set(), {}
    with checked(path, limit=TAR_LIMIT) as f, tarfile.open(fileobj=f, mode="r:") as archive:
        for entry in archive:
            safe(entry.name)
            require(not entry.pax_headers and not entry.sparse and entry.uid == entry.gid == entry.mtime == 0)
            require(entry.name == "release" or entry.name.startswith("release/"))
            rel = entry.name[8:]
            require(rel.partition("/")[0] != "node_modules", "checkout_refused")
            require(rel not in dirs and rel not in modes and (not rel or rel.rpartition("/")[0] in dirs),
                    "member_order_invalid")
            if entry.isdir():
                require(entry.mode == 0o555 and entry.size == 0 and len(dirs) < 200000)
                dirs.add(rel)
                # The exclusive staging directory itself represents release/.
                if stage and rel:
                    (stage / rel).mkdir(mode=0o700)
                continue
            require(entry.type in (tarfile.REGTYPE, tarfile.AREGTYPE) and rel in files, "file_unexpected")
            if rel == "source/backend.ts":
                require(entry.mode == 0o400)
            elif rel in ("workerd", "toolchain/node"):
                require(entry.mode == 0o555)
            elif rel == "toolchain/ca-certificates.crt":
                require(entry.mode == 0o444)
            else:
                require(entry.mode in (0o444, 0o555))
            modes[rel] = format(entry.mode, "04o")
            with archive.extractfile(entry) as src:
                if stage:
                    with (stage / rel).open("xb") as dst:
                        actual = transfer(src, dst)
                        dst.flush()
                        os.fchmod(dst.fileno(), entry.mode)
                else:
                    actual = transfer(src)
            require(actual == files[rel], "release_bytes_mismatch")
        require(f.seek(archive.offset) == archive.offset)
        # GNU tar pads two end blocks to a multiple of twenty blocks.
        tail = f.read(10753)
        require(1024 <= len(tail) <= 10752 and f.tell() % 10240 == 0 and not any(tail), "archive_end_invalid")
    require("" in dirs and modes.keys() == files.keys() and map_digest(modes) == modes_digest, "release_map_mismatch")
    if stage:
        for rel in sorted(dirs, reverse=True):
            (stage / rel).chmod(0o555)
    return dirs, modes


def walk(root, files, layout):
    dirs, modes = layout
    seen, folders = set(), set()
    def visit(path, rel):
        s = path.lstat()
        require(s.st_uid == os.geteuid() and s.st_gid == os.getegid(), "owner_changed")
        if stat.S_ISDIR(s.st_mode):
            require(rel in dirs and stat.S_IMODE(s.st_mode) == 0o555, "directory_changed")
            folders.add(rel)
            for child in path.iterdir():
                visit(child, str(child.relative_to(root)))
        else:
            require(rel in files)
            with checked(path, int(modes[rel], 8), TAR_LIMIT) as f:
                require(transfer(f) == files[rel], "tree_bytes_mismatch")
            seen.add(rel)
    visit(root, "")
    require(seen == files.keys() and folders == dirs, "tree_incomplete")


def persist_or_check_binding(action, resource_dir, binding):
    binding_path = resource_dir / ("oci-image-binding-" + binding["configDigest"][7:] + ".json")
    body_bytes = (json.dumps(binding, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    if action == "import":
        try:
            fd = os.open(binding_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        except FileExistsError:
            with checked(binding_path) as existing:
                require(existing.read() == body_bytes, "oci_binding_conflict")
        else:
            with os.fdopen(fd, "wb") as dst:
                dst.write(body_bytes)
                dst.flush()
                os.fsync(dst.fileno())
            sync_dir(resource_dir)
    with checked(binding_path) as f:
        persisted = f.read()
    require(persisted == body_bytes, "oci_binding_readback_mismatch")
    require(same(parse(persisted), binding), "oci_binding_readback_mismatch")
    return str(binding_path), digest(persisted)


def bee_install(action, inbox, root, receipt, cfg):
    policy = cfg["bindingPolicyBody"]
    if "beeBinarySha256" not in receipt:
        require("liveClient" not in policy, "bee_shipment_missing")
        return
    client = policy.get("liveClient")
    pin = receipt["shipmentSha256"]
    require(type(client) is dict and client.get("schema") == "pirate.local-bee-client/1"
            and client.get("payment") == "required" and client.get("mode") == "light"
            and client.get("version") == "2.8.5" and client.get("chainId") == 100
            and client.get("binarySha256") == BEE_PIN and client.get("shipmentSha256") == pin,
            "bee_policy_mismatch")
    folder = root.parent / ("bee-shipment-" + pin)
    require(folder != root and folder != inbox and folder not in inbox.parents)
    expected = {"shipment.json": (pin, LIMIT, 0o600),
                BOOT: (receipt["bootstrapSha256"], LIMIT, 0o600),
                BEE: (BEE_PIN, 96 * MIB, 0o400)}
    if action == "import" and not os.path.lexists(folder):
        with tempfile.TemporaryDirectory(prefix=".bee-", dir=root.parent) as scratch:
            stage = Path(scratch) / "payload"
            stage.mkdir(mode=0o700)
            for name, (sha, bound, mode) in expected.items():
                with checked(inbox / name, mode, bound) as src, (stage / name).open("xb") as dst:
                    require(transfer(src, dst) == sha, "bee_shipment_changed")
                    dst.flush()
                    os.fchmod(dst.fileno(), mode)
                    os.fsync(dst.fileno())
            sync_dir(stage)
            rename = ctypes.CDLL(None, use_errno=True).renameat2
            require(rename(-100, os.fsencode(stage), -100, os.fsencode(folder), 1) == 0,
                    "bee_promotion_refused")
            sync_dir(root.parent)
    private_dir(folder)
    require({p.name for p in folder.iterdir()} == set(expected), "bee_inventory")
    for name, (sha, bound, mode) in expected.items():
        with checked(folder / name, mode, bound) as src:
            require(transfer(src) == sha, "bee_install_changed")


def publish(root, inputs, layout):
    stage = Path(tempfile.mkdtemp(prefix=STAGE_PREFIX, dir=root.parent))
    try:
        private_dir(stage)
        mark_stage(stage)
        sync_fd = open_sync_target(stage)
        try:
            with part("write_tree"):
                require(release_tar(*inputs, stage) == layout)
            # The marker is not part of the release, so it goes before the last
            # check. A process killed from here to the rename leaves a stage
            # without one, which no later run removes.
            stage.chmod(0o700)
            (stage / MARKER).unlink()
            stage.chmod(0o555)
            with part("check_stage"):
                walk(stage, inputs[1], layout)
            # One checked sync covers every staged file, mode and directory.
            # Nothing may write to the stage between this and the rename.
            with part("sync_stage"):
                sync_filesystem(sync_fd, stage)
        finally:
            os.close(sync_fd)
        # The sealed stage is 0555, so its parent is what keeps it private.
        private_dir(root.parent)
        # Keep the sealed directory under its original parent. Moving it
        # across parents can require write permission to update its .. entry.
        # Linux renameat2(AT_FDCWD, ..., RENAME_NOREPLACE). No replace fallback.
        rename = ctypes.CDLL(None, use_errno=True).renameat2
        require(rename(-100, os.fsencode(stage), -100, os.fsencode(root), 1) == 0, "promotion_refused")
    except BaseException:
        # Nothing was published, and this run made the stage. Free its space now.
        try:
            remove_stage(stage)
        except OSError:
            pass  # Report the first failure, not this one.
        raise
    sync_dir(root.parent)


def install(action, inbox, m, body, expected, image_meta, args, receipt):
    config, config_pin, inspect, inspect_pin = args
    cfg = pinned_json(canonical(config), config_pin)
    store_mode = verify_inspect(pinned_json(canonical(inspect), inspect_pin), expected, image_meta)
    target(cfg, body, m["oci"]["planDirectory"], expected)
    receipt.update(provisionSha256=config_pin, inspectSha256=inspect_pin, storeMode=store_mode)
    root = canonical(body["root"])
    private_dir(root.parent)
    require(inbox != root and inbox not in root.parents)
    resource_dir = None
    if store_mode == "containerd-snapshotter":
        raw_res_dir = cfg["bindingPolicyBody"]["target"].get("resourceDirectory")
        require(type(raw_res_dir) is str, "resource_dir_required")
        resource_dir = canonical(raw_res_dir)
        private_dir(resource_dir)
        require(resource_dir != root and root not in resource_dir.parents and resource_dir not in root.parents
                and resource_dir != inbox and inbox not in resource_dir.parents, "resource_dir_invalid")
        if action == "import":
            binding = image_meta["derivedManifest"]["binding"]
            pre_path = resource_dir / ("oci-image-binding-" + binding["configDigest"][7:] + ".json")
            if os.path.lexists(pre_path):
                with checked(pre_path) as existing:
                    require(existing.read() == (json.dumps(binding, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8"), "oci_binding_conflict")
    for ancestor in (root, *root.parents):
        for name in (".git", "node_modules"):
            require(not os.path.lexists(ancestor / name), "checkout_refused")
    if action == "import":
        require(not os.path.lexists(root), "destination_exists")
    inputs = (inbox / ARCHIVE, body["files"], m["fileModesDigest"])
    with part("read_archive"):
        layout = release_tar(*inputs)
    bee_install(action, inbox, root, receipt, cfg)
    if action == "import":
        lock = lock_imports(root.parent)
        try:
            clear_stages(root.parent)
            publish(root, inputs, layout)
        finally:
            os.close(lock)
    with part("check_tree"):
        walk(root, body["files"], layout)
    if store_mode == "containerd-snapshotter":
        binding_file, binding_sha = persist_or_check_binding(
            action, resource_dir, image_meta["derivedManifest"]["binding"],
        )
        receipt.update(ociBindingFile=binding_file, ociBindingSha256=binding_sha)


def main():
    require(sys.flags.isolated and sys.dont_write_bytecode and os.getuid() == os.geteuid() != 0
            and os.getgid() == os.getegid() != 0, "non_root_required")
    os.umask(0o077)
    action, directory, pin, *args = sys.argv[1:]
    require((action == "verify" and not args) or (action in ("import", "check") and len(args) == 4))
    inbox = canonical(directory)
    require(Path(__file__).resolve() == inbox / CLI)
    m, body, expected, files, image_meta = verify(inbox, pin)
    receipt = dict(action=action, shipmentSha256=pin, imageId=expected["Id"],
                   imageSha256=files[IMAGE]["sha256"], fileCount=len(body["files"]),
                   bootstrapSha256=files[BOOT]["sha256"], daemonChecked=False)
    if BEE in files:
        receipt.update(beeBinarySha256=BEE_PIN)
    if image_meta["derivedManifest"] is not None:
        receipt["derivedManifest"] = image_meta["derivedManifest"]["digest"]
        receipt["derivedManifestSize"] = image_meta["derivedManifest"]["size"]
    if action == "verify":
        release_tar(inbox / ARCHIVE, body["files"], m["fileModesDigest"])
    else:
        install(action, inbox, m, body, expected, image_meta, args, receipt)
    print(json.dumps(receipt, separators=(",", ":")))


def refusal(error):
    # "error" never changes, so callers can keep matching it. "code" is optional.
    report = {"error": "shipment_refused"}
    if type(error) is Refused and len(error.args) == 1:
        code, = error.args
        if type(code) is str and code in SAFE_CODES:
            report["code"] = code
    return json.dumps(report, separators=(",", ":"))


def entry():
    try:
        main()
        # Flush here, or a full disk gets an interpreter message at exit.
        sys.stdout.flush()
        report_times()
        return
    except BaseException as error:
        interrupted = isinstance(error, KeyboardInterrupt)
        try:
            os.write(2, (refusal(error) + "\n").encode())
        except OSError:
            pass
    if interrupted:
        signal.signal(signal.SIGINT, signal.SIG_DFL)
        os.kill(os.getpid(), signal.SIGINT)
    # Skip interpreter shutdown, which would retry the flush and print its error.
    os._exit(1)


if __name__ == "__main__":
    entry()
