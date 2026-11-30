// Проверка здоровья, версии, установки и обновления CLI Antigravity (Install / agy update).

import { existsSync } from "node:fs";
import { experimental_execHostFile } from "@get-bb/plugin-sdk/process";
import {
  experimental_downloadedInstallerCommand,
  experimental_installationVerification,
} from "@get-bb/plugin-sdk/provider-bridge";
import { readAntigravityUsage, resolveAgyExecutable } from "./usage.js";

export type SemverTuple = readonly [number, number, number];

export const MIN_AGY_ACP_VERSION: SemverTuple = [1, 5, 0];
export const MINIMUM_SUPPORTED_AGY_VERSION = MIN_AGY_ACP_VERSION.join(".");
export const AGY_UNIX_INSTALLER_URL = "https://antigravity.google/cli/install.sh";
export const AGY_WINDOWS_INSTALLER_URL = "https://antigravity.google/cli/install.ps1";
export const AGY_LOGIN_COMMAND = "agy acp --login";

const UPDATE_CHECK_TIMEOUT_MS = 4_000;

export function parseAgySemver(text: string): SemverTuple | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function isAgyVersionTooOld(version: SemverTuple): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (version[i]! !== MIN_AGY_ACP_VERSION[i]!) {
      return version[i]! < MIN_AGY_ACP_VERSION[i]!;
    }
  }
  return false;
}

function isVersionNewer(latest: SemverTuple, current: SemverTuple): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (latest[i]! !== current[i]!) return latest[i]! > current[i]!;
  }
  return false;
}

export interface MaintenanceProbeOptions {
  agyExecutable?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  isMusl?: boolean;
  checkUpdates?: boolean;
  fetch?: typeof globalThis.fetch;
  resolveExecutable?: (explicitPath?: string) => Promise<string | null>;
  execFile?: typeof experimental_execHostFile;
}

export interface AntigravityInstallationStatus {
  executableName: string;
  executablePath: string | null;
  installed: boolean;
  installSource: "notInstalled" | "npmGlobal" | "external";
  currentVersion: string | null;
  latestVersion: string | null;
  minimumSupportedVersion: string | null;
  npmPackageName: string | null;
  npmGlobalPackageVersion: string | null;
  installAction: { kind: "install" | "update"; label: "Install" | "Update"; command: string } | null;
  needsUpdate: boolean;
  versionUnsupported: boolean;
}

export interface AntigravityHealthResult {
  supported: true;
  health: {
    status: "ready" | "not_installed" | "unauthenticated" | "expired" | "unsupported_version" | "unknown";
    statusMessage: string | null;
    accountEmail: string | null;
    planLabel: string | null;
    installedVersion: string | null;
    minimumSupportedVersion: string | null;
    canInstall: boolean;
    canUpdate: boolean;
    loginCommand: string | null;
    localLoginCommand?: string | null;
  };
}

function installerCommand(platform?: NodeJS.Platform) {
  return experimental_downloadedInstallerCommand(AGY_UNIX_INSTALLER_URL, {
    platform,
    powershellUrl: AGY_WINDOWS_INSTALLER_URL,
  });
}

function detectLinuxMusl(): boolean {
  return existsSync("/lib/libc.musl-x86_64.so.1") || existsSync("/lib/libc.musl-aarch64.so.1");
}

function resolveAgyManifestPlatform(
  platform: NodeJS.Platform,
  arch: string,
  isMusl?: boolean,
): string | null {
  const mappedArch = arch === "arm64" ? "arm64" : arch === "x64" ? "amd64" : null;
  if (!mappedArch) return null;
  if (platform === "darwin") return `darwin_${mappedArch}`;
  if (platform === "win32") return `windows_${mappedArch}`;
  if (platform === "linux") {
    const musl = typeof isMusl === "boolean" ? isMusl : detectLinuxMusl();
    return musl ? `linux_${mappedArch}_musl` : `linux_${mappedArch}`;
  }
  return null;
}

function extractDownloadBaseUrl(installerScript: string): string | null {
  const match = installerScript.match(/^\s*DOWNLOAD_BASE_URL=["'](https:\/\/[^"'\s]+)["']/m);
  if (!match?.[1]) return null;
  try {
    const url = new URL(match[1]);
    if (url.protocol !== "https:") return null;
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function sanitizeProbeEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(env)) {
    if (key === "ELECTRON_RUN_AS_NODE" || typeof val !== "string") continue;
    out[key] = val;
  }
  return out;
}

async function fetchLatestAntigravityVersion(options: MaintenanceProbeOptions): Promise<SemverTuple | null> {
  const manifestPlatform = resolveAgyManifestPlatform(
    options.platform ?? process.platform,
    options.arch ?? process.arch,
    options.isMusl,
  );
  if (!manifestPlatform) return null;

  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPDATE_CHECK_TIMEOUT_MS);
  timer.unref?.();
  try {
    const installerRes = await fetchImpl(AGY_UNIX_INSTALLER_URL, {
      signal: controller.signal,
      headers: { Accept: "text/plain" },
    });
    if (!installerRes.ok) return null;
    const baseUrl = extractDownloadBaseUrl(await installerRes.text());
    if (!baseUrl) return null;

    const manifestRes = await fetchImpl(`${baseUrl}/manifests/${manifestPlatform}.json`, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!manifestRes.ok) return null;
    const payload = (await manifestRes.json()) as { version?: unknown } | null;
    return typeof payload?.version === "string" ? parseAgySemver(payload.version) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function readAntigravityInstallationStatus(
  options: MaintenanceProbeOptions = {},
): Promise<AntigravityInstallationStatus> {
  const resolveExec = options.resolveExecutable ?? ((explicit) => resolveAgyExecutable(explicit));
  const run = options.execFile ?? experimental_execHostFile;
  const shouldCheckUpdates = options.checkUpdates === true;
  const cleanEnv = sanitizeProbeEnv(options.env ?? process.env);

  const executablePath = await resolveExec(options.agyExecutable);
  if (!executablePath) {
    const install = installerCommand(options.platform);
    const latestParsed = shouldCheckUpdates ? await fetchLatestAntigravityVersion(options) : null;
    return {
      executableName: "agy",
      executablePath: null,
      installed: false,
      installSource: "notInstalled",
      currentVersion: null,
      latestVersion: latestParsed ? latestParsed.join(".") : null,
      minimumSupportedVersion: MINIMUM_SUPPORTED_AGY_VERSION,
      npmPackageName: null,
      npmGlobalPackageVersion: null,
      installAction: { kind: "install", label: "Install", command: install.displayCommand },
      needsUpdate: false,
      versionUnsupported: false,
    };
  }

  const readInstalledVersion = async (): Promise<SemverTuple | null> => {
    try {
      const { stdout, stderr } = await run(executablePath, ["--version"], {
        cwd: options.cwd,
        env: cleanEnv,
        timeout: 10_000,
      });
      return parseAgySemver(`${stdout}\n${stderr}`);
    } catch {
      return null;
    }
  };

  const [currentParsed, latestParsed] = await Promise.all([
    readInstalledVersion(),
    shouldCheckUpdates ? fetchLatestAntigravityVersion(options) : Promise.resolve(null),
  ]);

  const currentVersion = currentParsed ? currentParsed.join(".") : null;
  const versionUnsupported = currentParsed ? isAgyVersionTooOld(currentParsed) : false;
  const latestVersion = latestParsed ? latestParsed.join(".") : null;
  const updateAvailable =
    currentParsed !== null && latestParsed !== null && isVersionNewer(latestParsed, currentParsed);

  return {
    executableName: "agy",
    executablePath,
    installed: true,
    installSource: "external",
    currentVersion,
    latestVersion,
    minimumSupportedVersion: MINIMUM_SUPPORTED_AGY_VERSION,
    npmPackageName: null,
    npmGlobalPackageVersion: null,
    installAction: { kind: "update", label: "Update", command: "agy update" },
    needsUpdate: versionUnsupported || updateAvailable,
    versionUnsupported,
  };
}

export async function planAntigravityInstallationRun(
  action: "install" | "update",
  options: MaintenanceProbeOptions = {},
) {
  const status = await readAntigravityInstallationStatus({ ...options, checkUpdates: false });
  if (action === "install") {
    return {
      available: true as const,
      command: installerCommand(options.platform),
      verification: experimental_installationVerification(status, "install"),
    };
  }
  if (!status.installed || !status.executablePath) {
    return {
      available: false as const,
      message: "CLI Antigravity (agy) не установлен на этой машине.",
    };
  }
  return {
    available: true as const,
    command: {
      command: status.executablePath,
      args: ["update"],
      displayCommand: "agy update",
    },
    verification: experimental_installationVerification(status, "update"),
  };
}

export async function readAntigravityHealth(
  options: MaintenanceProbeOptions = {},
): Promise<AntigravityHealthResult> {
  const status = await readAntigravityInstallationStatus({ ...options, checkUpdates: false });
  if (!status.installed) {
    return {
      supported: true,
      health: {
        status: "not_installed",
        statusMessage: `Установите Antigravity CLI (agy) версии ${MINIMUM_SUPPORTED_AGY_VERSION} или новее на этой машине.`,
        accountEmail: null,
        planLabel: null,
        installedVersion: null,
        minimumSupportedVersion: MINIMUM_SUPPORTED_AGY_VERSION,
        canInstall: true,
        canUpdate: false,
        loginCommand: AGY_LOGIN_COMMAND,
        localLoginCommand: AGY_LOGIN_COMMAND,
      },
    };
  }
  if (status.versionUnsupported) {
    return {
      supported: true,
      health: {
        status: "unsupported_version",
        statusMessage: `Установленный Antigravity CLI ${status.currentVersion} старше ${MINIMUM_SUPPORTED_AGY_VERSION}. Выполните \`agy update\`.`,
        accountEmail: null,
        planLabel: null,
        installedVersion: status.currentVersion,
        minimumSupportedVersion: MINIMUM_SUPPORTED_AGY_VERSION,
        canInstall: false,
        canUpdate: true,
        loginCommand: AGY_LOGIN_COMMAND,
        localLoginCommand: AGY_LOGIN_COMMAND,
      },
    };
  }

  try {
    const cleanEnv = sanitizeProbeEnv(options.env ?? process.env);
    const usageResult = await readAntigravityUsage({
      agyExecutable: status.executablePath ?? options.agyExecutable,
      env: cleanEnv,
    });
    if (usageResult.supported) {
      if (usageResult.usage.status === "unauthenticated") {
        return {
          supported: true,
          health: {
            status: "unauthenticated",
            statusMessage: `Добавьте аккаунт в пул (\`bb antigravity account add\`) или войдите локально командой \`${AGY_LOGIN_COMMAND}\`.`,
            accountEmail: null,
            planLabel: null,
            installedVersion: status.currentVersion,
            minimumSupportedVersion: MINIMUM_SUPPORTED_AGY_VERSION,
            canInstall: false,
            canUpdate: true,
            loginCommand: AGY_LOGIN_COMMAND,
            localLoginCommand: AGY_LOGIN_COMMAND,
          },
        };
      }
      if (usageResult.usage.status === "expired") {
        return {
          supported: true,
          health: {
            status: "expired",
            statusMessage: `Сессия Antigravity истекла. Обновите пул (\`bb antigravity account refresh\`) или выполните \`${AGY_LOGIN_COMMAND}\`.`,
            accountEmail: null,
            planLabel: null,
            installedVersion: status.currentVersion,
            minimumSupportedVersion: MINIMUM_SUPPORTED_AGY_VERSION,
            canInstall: false,
            canUpdate: true,
            loginCommand: AGY_LOGIN_COMMAND,
            localLoginCommand: AGY_LOGIN_COMMAND,
          },
        };
      }
      if (usageResult.usage.status === "ok") {
        return {
          supported: true,
          health: {
            status: "ready",
            statusMessage: null,
            accountEmail: usageResult.usage.accountEmail ?? null,
            planLabel: usageResult.usage.planLabel ?? null,
            installedVersion: status.currentVersion,
            minimumSupportedVersion: MINIMUM_SUPPORTED_AGY_VERSION,
            canInstall: false,
            canUpdate: true,
            loginCommand: AGY_LOGIN_COMMAND,
            localLoginCommand: AGY_LOGIN_COMMAND,
          },
        };
      }
    }
  } catch {
    // при временной недоступности /usage считаем установленный CLI готовым к запуску
  }

  return {
    supported: true,
    health: {
      status: "ready",
      statusMessage: null,
      accountEmail: null,
      planLabel: null,
      installedVersion: status.currentVersion,
      minimumSupportedVersion: MINIMUM_SUPPORTED_AGY_VERSION,
      canInstall: false,
      canUpdate: true,
      loginCommand: AGY_LOGIN_COMMAND,
      localLoginCommand: AGY_LOGIN_COMMAND,
    },
  };
}
