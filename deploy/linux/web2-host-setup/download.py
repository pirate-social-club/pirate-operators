"""Downloads over HTTPS. The pinned digest decides, not the server."""
import os
from pathlib import Path
import re
import ssl
import time
import urllib.parse
import urllib.request

from web2_host_setup_base import MIB, Stop, require, sha256


def https(url):
    require(type(url) is str, "download_url_invalid")
    u = urllib.parse.urlsplit(url)
    require(u.scheme == "https" and u.hostname and not u.username and not u.password and not u.query and not u.fragment
            and not re.search(r"[\s\x00-\x1f\x7f]", url), "download_url_invalid")
    return url.rstrip("/")


class HttpsOnly(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        require(urllib.parse.urlsplit(newurl).scheme == "https", "download_redirect_refused")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def download(url, target, pin, size=None, limit=16 * MIB):
    """Resume a partial file by size. The digest decides, not the server."""
    bound = size if size is not None else limit
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), HttpsOnly(),
                                         urllib.request.HTTPSHandler(context=ssl.create_default_context()))
    part = Path(str(target) + ".part")
    for attempt in range(4):
        have = part.stat().st_size if part.exists() else 0
        if have > bound:
            part.unlink()
            have = 0
        if size is not None and have == size:
            break
        request = urllib.request.Request(url, headers={"User-Agent": "web2-host-setup", **({"Range": f"bytes={have}-"} if have else {})})
        try:
            with opener.open(request, timeout=60) as reply:
                with open(part, "ab" if have and reply.status == 206 else "wb") as out:
                    while chunk := reply.read(MIB):
                        require(out.tell() + len(chunk) <= bound, "download_too_large")
                        out.write(chunk)
                    out.flush()
                    os.fsync(out.fileno())  # Before it gets its final name.
            if size is None or part.stat().st_size == size:
                break
        except OSError:
            if size is None:
                part.unlink(missing_ok=True)
            if attempt == 3:
                raise Stop("download_failed", file=target.name)
            time.sleep(attempt + 1)
    if not part.exists() or (size is not None and part.stat().st_size != size) or sha256(part) != pin:
        part.unlink(missing_ok=True)
        raise Stop("download_digest_mismatch", file=target.name)
    os.replace(part, target)
