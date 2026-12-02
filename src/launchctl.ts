import { LaunchAgentError } from "./errors.ts";

export const LAUNCHCTL_PATH = "/bin/launchctl";

export interface LaunchctlCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Minimal launchctl client for one-shot temporary LaunchAgents.
 *
 * Intentionally omits `enable` and `disable`: `disable` records persistent
 * entries in launchd's overrides database keyed by label, whereas `bootout`
 * cleanly unloads a temporary service without leaving persistent state behind.
 */
export interface LaunchctlClient {
  bootstrap(domain: string, plistPath: string): Promise<void>;
  kickstart(service: string): Promise<void>;
  bootout(service: string): Promise<LaunchctlCommandResult>;
}

async function execLaunchctl(
  binaryPath: string,
  args: readonly string[],
): Promise<LaunchctlCommandResult> {
  const proc = Bun.spawn([binaryPath, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { exitCode, stdout, stderr };
}

function formatFailure(subcommand: string, result: LaunchctlCommandResult): string {
  // launchctl's generic root advice conflicts with this CLI's per-user contract.
  // Preserve every other diagnostic, including the original failure and status.
  const detail = (result.stderr.trim() || result.stdout.trim())
    .split("\n")
    .filter((line) => line.trim() !== "Try re-running the command as root for richer errors.")
    .join("\n")
    .trim();
  return detail
    ? `launchctl ${subcommand} failed (exit ${result.exitCode}): ${detail}`
    : `launchctl ${subcommand} failed with exit code ${result.exitCode}`;
}

function formatBootstrapFailure(domain: string, result: LaunchctlCommandResult): string {
  const lines = [formatFailure(`bootstrap ${domain}`, result)];
  if (result.exitCode === 5) {
    lines.push("Exit 5 alone does not identify the cause; launchd may have denied the caller.");
  }
  lines.push(
    "Use a logged-in macOS GUI session as your normal user (not sudo).",
    "If a sandbox blocks launchctl, use your host's approval flow; this CLI cannot grant that permission.",
    "Retry with --verbose --keep-logs to retain agent.plist and any job logs for inspection.",
  );
  return lines.join("\n");
}

export function createSystemLaunchctl(binaryPath = LAUNCHCTL_PATH): LaunchctlClient {
  return {
    async bootstrap(domain: string, plistPath: string): Promise<void> {
      const result = await execLaunchctl(binaryPath, ["bootstrap", domain, plistPath]);
      if (result.exitCode !== 0) {
        throw new LaunchAgentError(
          "LAUNCHCTL_FAILED",
          result.exitCode,
          formatBootstrapFailure(domain, result),
        );
      }
    },

    async kickstart(service: string): Promise<void> {
      const result = await execLaunchctl(binaryPath, ["kickstart", service]);
      if (result.exitCode !== 0) {
        throw new LaunchAgentError(
          "LAUNCHCTL_FAILED",
          result.exitCode,
          formatFailure(`kickstart ${service}`, result),
        );
      }
    },

    async bootout(service: string): Promise<LaunchctlCommandResult> {
      return execLaunchctl(binaryPath, ["bootout", service]);
    },
  };
}
