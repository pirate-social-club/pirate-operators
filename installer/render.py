"""Release review tool. Print the single README block from the five workflow assignments."""
from hashlib import sha256
from pathlib import Path
import re
import shlex
import subprocess
import sys

LOGIN = Path(__file__).with_name("login.py").read_text()
REPO = "pirate-social-club/pirate-operators"
FIELDS = ("COMMIT", "SHIPMENT_SHA256", "DOWNLOAD_SHA256", "RECEIVER_SHA256", "SETUP_SHA256")


def render(pins, service, bootstrap_sha, github="https://github.com/"+REPO, raw="https://raw.githubusercontent.com/"+REPO):
    if set(pins) != set(FIELDS) or not re.fullmatch("[0-9a-f]{40}", pins["COMMIT"]):
        raise ValueError("Expected the five reviewed assignments from the release summary")
    if not all(re.fullmatch("[0-9a-f]{64}", pin) for pin in [bootstrap_sha, *(pins[key] for key in FIELDS[1:])]):
        raise ValueError("Invalid SHA-256")
    if not all(re.fullmatch(r"https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._/-]*)?", url)
               for url in (service, github, raw)):
        raise ValueError("Use public HTTPS endpoints without credentials")
    if not re.fullmatch(r"https://[A-Za-z0-9.-]+(:[0-9]+)?", service):
        raise ValueError("Supply the public service origin without a path")
    args = " \\\n    ".join(pins[key] for key in FIELDS[1:])
    return f"""/usr/bin/python3 -ISB -c {shlex.quote(LOGIN)} <<'PIRATE_INSTALL'
(
  set -eu
  umask 077
  commit={pins['COMMIT']}
  dir=$(mktemp -d)
  trap 'rm -f "$dir/start.py" && rmdir "$dir"' EXIT
  curl -q -fsSL --proto '=https' --max-time 90 --max-filesize 1048576 \\
    "{raw}/$commit/installer/bootstrap.py" | head -c 1048577 > "$dir/start.py"
  printf '%s  %s\\n' {bootstrap_sha} "$dir/start.py" | sha256sum --check --strict -
  /usr/bin/python3 -I -B "$dir/start.py" "{github}/releases/download/release-$commit" "{service}/install/v1/$commit" \\
    {args}
)
PIRATE_INSTALL"""


if __name__ == "__main__":
    summary, service = sys.argv[1:]
    rows = [line.strip().split("=", 1) for line in Path(summary).read_text().splitlines() if line.strip()]
    if len(rows) != len(FIELDS):
        sys.exit("Supply exactly the five assignments from the release summary.")
    pins = dict(rows)
    root = Path(__file__).resolve().parents[1]
    git = ["git", "-C", root]
    head = subprocess.check_output([*git, "rev-parse", "HEAD"], text=True).strip()
    if head != pins.get("COMMIT"):
        sys.exit("Check out the exact approved VPS commit before rendering.")
    for file, contents in (("installer/render.py", Path(__file__).read_bytes()), ("installer/login.py", LOGIN.encode())):
        if subprocess.check_output([*git, "show", head + ":" + file]) != contents:
            sys.exit("Render only the committed installer and login code.")
    committed = subprocess.check_output([*git, "show", head + ":installer/bootstrap.py"])
    if committed != (root / "installer/bootstrap.py").read_bytes() or len(committed) > 1048576:
        sys.exit("The bootstrap must match the release commit and fit in 1 MiB.")
    print(render(pins, service, sha256(committed).hexdigest()))
