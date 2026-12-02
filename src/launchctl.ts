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
  const detail = result.stderr.trim() || result.stdout.trim();
  return detail
    ? `launchctl ${subcommand} failed (exit ${result.exitCode}): ${detail}`
    : `launchctl ${subcommand} failed with exit code ${result.exitCode}`;
}

export function createSystemLaunchctl(binaryPath = LAUNCHCTL_PATH): LaunchctlClient {
  return {
    async bootstrap(domain: string, plistPath: string): Promise<void> {
      const result = await execLaunchctl(binaryPath, ["bootstrap", domain, plistPath]);
      if (result.exitCode !== 0) {
        throw new LaunchAgentError(
          "LAUNCHCTL_FAILED",
          result.exitCode,
          formatFailure(`bootstrap ${domain}`, result),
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
