import { chmod, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hash } from "../../deploy/linux/backend-state.ts";
import {
  createDisposableInstallationFixture,
  reserveDistinctLoopbackPorts,
} from "./web2-upgrade-installation.ts";

export async function hashTree(rootDir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(dir: string, prefix: string) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isFile()) {
        out[rel] = hash(await readFile(full));
      }
    }
  }
  await walk(rootDir, "");
  return out;
}

export async function createInstalledBootEntry(
  f: Pick<Awaited<ReturnType<typeof createDisposableInstallationFixture>>, "root" | "deployment" | "installationId" | "dirs" | "gen1Bootstrap" |
    "trust" | "priorPolicy" | "keyAuthenticationFile" | "keySocket" | "hosted" | "origin" | "ingress" | "ingressTlsCertFile" | "input" | "policyDoc">,
  /** A site on a primary Handshake name has its Wizard beside its entrance file. */
  serviceWizardDir = join(f.root, "boot-wizard"),
) {
  const serviceDir = join(f.root, "installed-service-boot");
  const serviceSecretsDir = join(serviceDir, "service-secrets");
  const serviceNonceDir = join(f.root, "boot-nonces");
  await mkdir(serviceSecretsDir, { recursive: true, mode: 0o700 });
  await chmod(serviceDir, 0o700);
  await mkdir(serviceWizardDir, { recursive: true, mode: 0o700 });
  await mkdir(serviceNonceDir, { recursive: true, mode: 0o700 });

  const [frontPort, innerPort] = await reserveDistinctLoopbackPorts(2);
  const serviceConfigPath = join(serviceDir, "web2-local-installation.json");
  const runtimeProfilePath = join(serviceDir, "web2-runtime-profile.json");
  const backendConfigPath = join(serviceSecretsDir, "backend.json");

  const {
    schema: _ds,
    name: _dn,
    origin: _do,
    planId: _dp,
    directoryProfile: _ddp,
    ...wizardDeployment
  } = f.deployment;
  const gen1RuntimeProfileObj = {
    schema: "pirate.linux-web2-runtime/1",
    installationId: f.installationId,
    backendConfigurationFile: join(f.dirs.gen1Release, "source/backend.ts"),
    wizardDirectory: serviceWizardDir,
    pairingNonceDirectory: serviceNonceDir,
    frontPort,
    innerPort,
  };
  const gen1LocalConfigObj = {
    schema: "pirate.web2-local-installation/1",
    release: f.gen1Bootstrap,
    trust: f.trust,
    runtimeProfileFile: runtimeProfilePath,
  };
  const gen1BackendConfigObj = {
    schema: "pirate.production-web2-bootstrap/1",
    installationId: f.installationId,
    controlDirectory: f.dirs.control,
    bootstrap: f.gen1Bootstrap,
    trust: f.trust,
    bindingPolicy: f.priorPolicy,
    keyAuthenticationFile: f.keyAuthenticationFile,
    keyAgent: { socket: f.keySocket, web2SigningDirectory: f.dirs.web2Signing },
    managedInputsFile: join(serviceSecretsDir, "managed-inputs.json"),
    managedInputsTrust: f.trust,
    rpcTransportUrl: f.hosted.proxyUrl,
    signingOrigin: f.origin,
    wizardDirectory: serviceWizardDir,
    media: { keyRef: "media-vault", keyGeneration: 1 },
    dns: { serverIpv4: f.ingress.tls.kind === "hns-primary" ? f.ingress.tls.placement!.ipv4 : "127.0.0.1" },
    canonicalIngress: { port: f.ingress.httpsPort, caFile: f.ingressTlsCertFile },
    wizard: {
      notice: "Test boot entry",
      deployment: wizardDeployment,
      configuration: {
        operatorPayments: f.input.config.operatorPayments,
        signingKeyId: f.input.config.feed.signingKeyId,
        policies: f.input.config.policies,
      },
      policy: f.policyDoc,
    },
  };
  const writeGen1BootEntry = async () => {
    await writeFile(runtimeProfilePath, JSON.stringify(gen1RuntimeProfileObj, null, 2) + "\n", { mode: 0o600 });
    await writeFile(serviceConfigPath, JSON.stringify(gen1LocalConfigObj, null, 2) + "\n", { mode: 0o600 });
    await writeFile(backendConfigPath, JSON.stringify(gen1BackendConfigObj, null, 2) + "\n", { mode: 0o600 });
  };
  await writeGen1BootEntry();
  return {
    serviceConfigPath, runtimeProfilePath, backendConfigPath,
    gen1RuntimeProfileObj, gen1BackendConfigObj, writeGen1BootEntry,
    gen1LocalConfigObj,
  };
}
