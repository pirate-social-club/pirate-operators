#!/usr/bin/env python3
"""Standalone offline receiver. Pin this file before invoking python3 -I -B.
No engine, checkout, installed interpreter, archive code or issuer is invoked.
"""
import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tarfile
import tempfile

MIB = 1024 ** 2
LIMIT = 16 * MIB
TAR_LIMIT = 32 * 1024 ** 3
MANIFEST = "release-build-manifest.json"
BOOT = "bootstrap-body.json"
ARCHIVE = "release-primary.tar"
IMAGE = "image.tar"
CLI = "web2-release-shipment-cli.py"
NAMES = {MANIFEST, BOOT, ARCHIVE, IMAGE, CLI}


def require(condition, code="shipment_invalid"):
    if not condition:
        raise ValueError(code)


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
            all(image["config"][k] == expected[k] for k in ("User", "Entrypoint", "Cmd")), "image_config_mismatch")
    if "index.json" in members:
        item, = parse(read("index.json"))["manifests"]
        require(not {"org.opencontainers.image.ref.name", "io.containerd.image.name"}.intersection(
            item.get("annotations", {})), "image_tag_refused")
        ref = item["digest"]
        require(re.fullmatch("sha256:[0-9a-f]{64}", ref))
        payload = read("blobs/sha256/" + ref[7:])
        require("sha256:" + digest(payload) == ref and parse(payload)["config"]["digest"] == expected["Id"],
                "image_index_mismatch")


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
    require(index["schema"] == "pirate.web2-release-shipment/1" and set(index) == {"schema", "files"})
    files = index["files"]
    require(set(files) == NAMES and {p.name for p in inbox.iterdir()} == NAMES | {"shipment.json"}, "shipment_incomplete")
    for name in sorted(NAMES):
        with checked(inbox / name, limit=TAR_LIMIT if name in (IMAGE, ARCHIVE) else LIMIT) as f:
            require(files[name] == {"size": os.fstat(f.fileno()).st_size, "sha256": transfer(f)}, "checksum_mismatch")
    m = pinned_json(inbox / MANIFEST, files[MANIFEST]["sha256"])
    body = pinned_json(inbox / BOOT, files[BOOT]["sha256"])
    pair = m["reproducibleBuild"]
    require(files[ARCHIVE]["sha256"] == pair["primaryArchiveSha256"] == pair["pairedArchiveSha256"], "pair_mismatch")
    expected = identities(m, body)
    with checked(inbox / IMAGE, limit=TAR_LIMIT) as f, tarfile.open(fileobj=f, mode="r:") as archive:
        image_metadata(archive, expected)
    return m, body, expected, files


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
    mounted = False
    for mount in app["mounts"]:
        dest = Path(mount["target"])
        require(dest.anchor == "/" and str(dest) == mount["target"] and ".." not in dest.parts)
        if dest.is_relative_to(root) or Path(root).is_relative_to(dest):
            require(str(dest) == mount["source"] == root and mount["readOnly"] is True)
        if dest.is_relative_to(plan) or Path(plan).is_relative_to(dest):
            require(not mounted and str(dest) == mount["source"] == plan and mount["readOnly"] is True)
            mounted = True
    require(mounted, "configuration_mount_missing")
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
                        os.fsync(dst.fileno())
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
            folder = stage / rel
            folder.chmod(0o555)
            sync_dir(folder)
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


def install(action, inbox, m, body, expected, args, receipt):
    config, config_pin, inspect, inspect_pin = args
    cfg = pinned_json(canonical(config), config_pin)
    require(pinned_json(canonical(inspect), inspect_pin) == expected, "inspect_mismatch")
    target(cfg, body, m["oci"]["planDirectory"], expected)
    receipt.update(provisionSha256=config_pin, inspectSha256=inspect_pin)
    root = canonical(body["root"])
    private_dir(root.parent)
    require(inbox != root and inbox not in root.parents)
    for ancestor in (root, *root.parents):
        for name in (".git", "node_modules"):
            require(not os.path.lexists(ancestor / name), "checkout_refused")
    if action == "import":
        require(not os.path.lexists(root), "destination_exists")
    inputs = (inbox / ARCHIVE, body["files"], m["fileModesDigest"])
    layout = release_tar(*inputs)
    if action == "import":
        stage = Path(tempfile.mkdtemp(prefix=".shipment-", dir=root.parent))
        sync_dir(root.parent)
        require(release_tar(*inputs, stage) == layout)
        walk(stage, body["files"], layout)
        # Keep the sealed directory under its original parent. Moving it
        # across parents can require write permission to update its .. entry.
        # Linux renameat2(AT_FDCWD, ..., RENAME_NOREPLACE). No replace fallback.
        rename = ctypes.CDLL(None, use_errno=True).renameat2
        require(rename(-100, os.fsencode(stage), -100, os.fsencode(root), 1) == 0, "promotion_refused")
        sync_dir(root.parent)
    walk(root, body["files"], layout)


def main():
    require(sys.flags.isolated and sys.dont_write_bytecode and os.getuid() == os.geteuid() != 0
            and os.getgid() == os.getegid() != 0, "non_root_required")
    os.umask(0o077)
    action, directory, pin, *args = sys.argv[1:]
    require((action == "verify" and not args) or (action in ("import", "check") and len(args) == 4))
    inbox = canonical(directory)
    require(Path(__file__).resolve() == inbox / CLI)
    m, body, expected, files = verify(inbox, pin)
    receipt = dict(action=action, shipmentSha256=pin, imageId=expected["Id"],
                   imageSha256=files[IMAGE]["sha256"], fileCount=len(body["files"]),
                   bootstrapSha256=files[BOOT]["sha256"], daemonChecked=False)
    if action == "verify":
        release_tar(inbox / ARCHIVE, body["files"], m["fileModesDigest"])
    else:
        install(action, inbox, m, body, expected, args, receipt)
    print(json.dumps(receipt, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        print('{"error":"shipment_refused"}', file=sys.stderr)
        sys.exit(1)
