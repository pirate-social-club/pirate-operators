# The Handshake name on the server

A site can have one Handshake name of two labels, such as `club.example-name`, beside its web address. The Caddy process that serves the site also answers this name, and only sends visitors on to the web address. The name has no application, no sign-in and no posting of its own, and it proves nothing about who owns the community. The README says which [addresses a community can have](../../README.md#community-addresses).

Setup does all the work on the server when the owner enters the name on [the names page](../BARE-SERVER-GUIDE.md#choose-the-names) or when `hnsHostname` is in [the choices](host-setup.md#2-write-the-choices). A site without a Handshake name can get one in [an upgrade](upgrade.md#add-a-name). No command changes or removes it afterwards.

## What setup makes

Setup makes a key and a self-signed certificate for this name alone, valid for 30 years. It prints two records as `hnsRecords`, an `A` record with the server's address and a `TLSA 3 1 1` record at `_443._tcp.<name>` with the digest of the key. The owner publishes both in the signed Handshake zone. Nothing on the server reads or changes that zone.

The signed host policy names the certificate and the key in `ingress.hnsRedirect`:

| Field | Value |
| --- | --- |
| `hnsHostname` | The name |
| `tlsCertFile`, `tlsKeyFile` | Absolute paths of the two files, in folders that hold nothing else of the service |
| `tlsCertSha256` | SHA-256 of the certificate file |
| `allowedSpkiSha256` | One or two SHA-256 digests of the public key, the same as in the `TLSA` record |

The policy fixes the exact certificate file. A new certificate is refused, even with the same key. So keep a copy of the folder, and never edit or replace a file in it.

## What a visitor gets

| Request | Answer |
| --- | --- |
| HTTPS to the Handshake name, any path | `302` to the root of the web address, with `Cache-Control: no-store` and no cookie. Path and query are dropped |
| HTTPS to the Handshake name with TLS 1.2 | Refused. The name needs TLS 1.3 |
| HTTP to the web address | `308` to HTTPS |
| HTTP to the Handshake name or any other name, or a host that differs from the name in the TLS handshake | `421` |

The server never asks a certificate authority for a certificate of the Handshake name. A browser trusts it only through the `TLSA` record, so visitors need a browser or resolver that supports Handshake names.

## Low ports

With two names, Caddy runs without any Linux capability. The service starts it through `/usr/bin/setpriv`, which clears them and sets `no_new_privs`, and then checks that the process has none. So ordinary accounts must be allowed to open ports 80 and 443: `net.ipv4.ip_unprivileged_port_start` must be 80 or lower. [Open the low ports](../BARE-SERVER-GUIDE.md#open-the-low-ports-for-a-handshake-name) says how and what that means for the server. The pinned Caddy program itself must have no file capability, so `getcap` prints nothing for it.

## If the name stops working

At every start the service checks the certificate, the key and the redirect itself. A fault in them never stops the site. It starts once more without the name, and the service journal gets one line with `"event":"hns_redirect_disabled"` and a fixed `reason`. [The host inspection](../../deploy/linux/README-web2-host-inspect.md) shows the same under `names.hnsRedirect`. Watch for that line. Repair the cause and restart the service, which tries both names again. No new approval is needed.

| `reason` | Cause |
| --- | --- |
| `shared_ingress_unprivileged_port_start` | The port limit is above 80 again, for example after a reboot |
| `hns_tls_cert_changed`, `hns_tls_cert_file_invalid`, `shared_ingress_single_leaf_required` | The certificate file is not the signed one, or others can write to it |
| `shared_ingress_key_mismatch`, `shared_ingress_single_key_required` | The key file does not belong to the certificate |
| `ENOENT` | A file or folder is missing |
| `shared_ingress_start_timed_out`, `shared_ingress_readback_failed` | Caddy did not answer correctly for the name within 30 seconds |

`ingress_port_in_use` is no fault of the name. Another program holds port 80 or 443, which the site needs too.

The server cannot see whether the zone, its signatures or the records are still right. Check these from outside from time to time. For the certificate and the redirect:

```sh
NAME='club.example-name'
SERVER='203.0.113.10'
openssl s_client -connect "$SERVER:443" -servername "$NAME" -tls1_3 </dev/null 2>/dev/null |
  openssl x509 -pubkey -noout | openssl pkey -pubin -outform DER | sha256sum
curl --insecure --silent --show-error --output /dev/null --dump-header - \
  --resolve "$NAME:443:$SERVER" "https://$NAME/"
```

The first command must print the digest in the `TLSA` record. The second must show `302`, your web address as `location` and `cache-control: no-store`. Neither shows that the name resolves. For that, ask a validating Handshake resolver for the `A` record of the name and the `TLSA` record of `_443._tcp.<name>`, and compare both with `hnsRecords`.
