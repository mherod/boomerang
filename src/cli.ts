#!/usr/bin/env bun

import { resolve } from "node:path";
import { EXIT_CODES, LaunchAgentError, type SignalAbortReason } from "./errors.ts";
import type { LaunchctlClient } from "./launchctl.ts";
import {
  DEFAULT_LABEL_PREFIX,
  DEFAULT_TIMEOUT_SECONDS,
  runViaLaunchAgent,
  type OutputSink,
} from "./runner.ts";

export interface CliRunOptions {
  readonly target: string;
  readonly args: readonly string[];
  readonly timeoutSeconds: number | null;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly keepLogs: boolean;
  readonly verbose: boolean;
  readonly labelPrefix: string;
}

export type ParsedCli =
  | { readonly kind: "help" }
  | { readonly kind: "run"; readonly options: CliRunOptions };

export interface RunCliDependencies {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly stdout?: OutputSink | undefined;
  readonly stderr?: OutputSink | undefined;
  readonly writeInfo?: ((text: string) => void) | undefined;
  readonly writeError?: ((text: string) => void) | undefined;
  readonly launchctl?: LaunchctlClient | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly uid?: number | undefined;
  readonly cwd?: string | undefined;
  readonly installSignalHandlers?: boolean | undefined;
}

export const HELP_TEXT = `Usage: boomerang [options] [--] <executable> [args...]

Run an executable or script on macOS via a temporary launchd LaunchAgent
in the current user's GUI (Aqua) session, outside the caller's process tree.

Options:
  -t, --timeout <seconds>   Timeout in seconds (default: ${DEFAULT_TIMEOUT_SECONDS}, 0 = no timeout)
                            [env: TEMP_AGENT_TIMEOUT]
      --no-timeout          Disable timeout
  -C, --cwd <dir>           Working directory for the job (default: current directory)
  -e, --env <KEY=VALUE>     Set an environment variable for the job (repeatable)
  -k, --keep-logs           Retain temporary directory (plist & logs) after exit
                            [env: KEEP_TEMP_AGENT_LOGS=1]
      --label-prefix <str>  Label prefix for temporary LaunchAgent (default: ${DEFAULT_LABEL_PREFIX})
  -v, --verbose             Print LaunchAgent lifecycle messages to stderr
  -h, --help                Show this help message

Examples:
  boomerang say "hello"
  boomerang --timeout 15 --verbose say "hello"
  boomerang --verbose --keep-logs ./payload.sh "argument with spaces"

Notes:
  - The unsandboxyourself command remains available as an alias.
  - Option parsing stops at the first positional argument or "--".
    All arguments after <executable> are passed verbatim via argv.
  - Nothing is installed in ~/Library/LaunchAgents; the plist lives in a
    private temporary directory and is unloaded with \`launchctl bootout\`.
  - Requires a logged-in macOS GUI session and permission to use launchctl.
    If a sandbox blocks it, use your execution host's approval flow.
  - Runs as the logged-in user (never with sudo); does not grant elevated
    privileges or bypass security controls.
`;

function parseTimeoutValue(raw: string, source: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new LaunchAgentError(
      "INVALID_USAGE",
      EXIT_CODES.USAGE,
      `Invalid ${source}: expected a non-negative number of seconds.`,
    );
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) {
    throw new LaunchAgentError(
      "INVALID_USAGE",
      EXIT_CODES.USAGE,
      `Invalid ${source} "${raw}": expected a non-negative number of seconds.`,
    );
  }
  return value === 0 ? null : value;
}

function parseEnvFlag(raw: string): [string, string] {
  const separatorIndex = raw.indexOf("=");
  if (separatorIndex <= 0) {
    throw new LaunchAgentError(
      "INVALID_USAGE",
      EXIT_CODES.USAGE,
      `Invalid --env argument "${raw}": expected KEY=VALUE.`,
    );
  }
  return [raw.slice(0, separatorIndex), raw.slice(separatorIndex + 1)];
}

function parseKeepLogsEnv(raw: string | undefined): boolean {
  if (!raw) {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

function readOptionValue(
  argv: readonly string[],
  index: number,
  flag: string,
  inlineValue: string | undefined,
): { readonly value: string; readonly nextIndex: number } {
  if (inlineValue !== undefined) {
    return { value: inlineValue, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined) {
    throw new LaunchAgentError(
      "INVALID_USAGE",
      EXIT_CODES.USAGE,
      `Missing value for option ${flag}.`,
    );
  }
  return { value: next, nextIndex: index + 1 };
}

export function parseCliArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): ParsedCli {
  let timeoutSeconds: number | null =
    env.TEMP_AGENT_TIMEOUT !== undefined && env.TEMP_AGENT_TIMEOUT.trim() !== ""
      ? parseTimeoutValue(env.TEMP_AGENT_TIMEOUT, "TEMP_AGENT_TIMEOUT")
      : DEFAULT_TIMEOUT_SECONDS;
  let keepLogs = parseKeepLogsEnv(env.KEEP_TEMP_AGENT_LOGS);
  let verbose = false;
  let cwd: string | undefined;
  let labelPrefix = DEFAULT_LABEL_PREFIX;
  let extraEnv: Record<string, string> | undefined;

  let i = 0;
  while (i < argv.length) {
    const token = argv[i]!;

    if (token === "--") {
      i += 1;
      break;
    }

    if (!token.startsWith("-") || token === "-") {
      break;
    }

    const eqIndex = token.indexOf("=");
    const flag = eqIndex === -1 ? token : token.slice(0, eqIndex);
    const inlineValue = eqIndex === -1 ? undefined : token.slice(eqIndex + 1);

    switch (flag) {
      case "-h":
      case "--help":
        if (inlineValue !== undefined) {
          throw new LaunchAgentError(
            "INVALID_USAGE",
            EXIT_CODES.USAGE,
            `Option ${flag} does not accept a value.`,
          );
        }
        return { kind: "help" };

      case "-k":
      case "--keep-logs":
        if (inlineValue !== undefined) {
          throw new LaunchAgentError(
            "INVALID_USAGE",
            EXIT_CODES.USAGE,
            `Option ${flag} does not accept a value.`,
          );
        }
        keepLogs = true;
        break;

      case "-v":
      case "--verbose":
        if (inlineValue !== undefined) {
          throw new LaunchAgentError(
            "INVALID_USAGE",
            EXIT_CODES.USAGE,
            `Option ${flag} does not accept a value.`,
          );
        }
        verbose = true;
        break;

      case "--no-timeout":
        if (inlineValue !== undefined) {
          throw new LaunchAgentError(
            "INVALID_USAGE",
            EXIT_CODES.USAGE,
            `Option ${flag} does not accept a value.`,
          );
        }
        timeoutSeconds = null;
        break;

      case "-t":
      case "--timeout": {
        const res = readOptionValue(argv, i, flag, inlineValue);
        timeoutSeconds = parseTimeoutValue(res.value, flag);
        i = res.nextIndex;
        break;
      }

      case "-C":
      case "--cwd": {
        const res = readOptionValue(argv, i, flag, inlineValue);
        if (res.value.length === 0) {
          throw new LaunchAgentError(
            "INVALID_USAGE",
            EXIT_CODES.USAGE,
            `Option ${flag} cannot be empty.`,
          );
        }
        cwd = res.value;
        i = res.nextIndex;
        break;
      }

      case "-e":
      case "--env": {
        const res = readOptionValue(argv, i, flag, inlineValue);
        const [key, value] = parseEnvFlag(res.value);
        extraEnv ??= {};
        extraEnv[key] = value;
        i = res.nextIndex;
        break;
      }

      case "--label-prefix": {
        const res = readOptionValue(argv, i, flag, inlineValue);
        labelPrefix = res.value;
        i = res.nextIndex;
        break;
      }

      default:
        throw new LaunchAgentError(
          "INVALID_USAGE",
          EXIT_CODES.USAGE,
          `Unknown option: ${token}\nRun with --help for usage.`,
        );
    }

    i += 1;
  }

  const target = argv[i];
  if (target === undefined) {
    throw new LaunchAgentError(
      "INVALID_USAGE",
      EXIT_CODES.USAGE,
      "Usage: boomerang [options] [--] <executable> [args...]\nRun with --help for details.",
    );
  }

  return {
    kind: "run",
    options: {
      target,
      args: argv.slice(i + 1),
      timeoutSeconds,
      cwd,
      env: extraEnv,
      keepLogs,
      verbose,
      labelPrefix,
    },
  };
}

export async function runCli(
  argv: readonly string[],
  deps: RunCliDependencies = {},
): Promise<number> {
  const writeInfo = deps.writeInfo ?? ((text: string) => process.stdout.write(text));
  const writeError = deps.writeError ?? ((text: string) => process.stderr.write(text));
  const installSignalHandlers = deps.installSignalHandlers ?? true;

  let parsed: ParsedCli;
  try {
    parsed = parseCliArgs(argv, deps.env ?? process.env);
  } catch (err) {
    if (err instanceof LaunchAgentError) {
      writeError(`${err.message}\n`);
      return err.exitCode;
    }
    writeError(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (parsed.kind === "help") {
    writeInfo(HELP_TEXT);
    return 0;
  }

  const abortController = new AbortController();
  let signalReceived = false;

  const makeSignalHandler = (sig: "SIGINT" | "SIGTERM", exitCode: number) => () => {
    if (signalReceived) {
      process.exit(exitCode);
    }
    signalReceived = true;
    const reason: SignalAbortReason = { signal: sig, exitCode };
    abortController.abort(reason);
  };

  const onSigInt = makeSignalHandler("SIGINT", EXIT_CODES.SIGINT);
  const onSigTerm = makeSignalHandler("SIGTERM", EXIT_CODES.SIGTERM);

  if (installSignalHandlers) {
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);
  }

  try {
    const resolvedCwdOption =
      parsed.options.cwd !== undefined
        ? deps.cwd !== undefined
          ? resolve(deps.cwd, parsed.options.cwd)
          : parsed.options.cwd
        : deps.cwd;

    const result = await runViaLaunchAgent({
      target: parsed.options.target,
      args: parsed.options.args,
      cwd: resolvedCwdOption,
      resolveBaseDir: deps.cwd,
      timeoutSeconds: parsed.options.timeoutSeconds,
      keepLogs: parsed.options.keepLogs,
      verbose: parsed.options.verbose,
      labelPrefix: parsed.options.labelPrefix,
      env: parsed.options.env,
      stdout: deps.stdout,
      stderr: deps.stderr,
      log: (message) => writeError(`${message}\n`),
      signal: abortController.signal,
      launchctl: deps.launchctl,
      platform: deps.platform,
      uid: deps.uid,
    });

    return result.exitCode;
  } catch (err) {
    if (err instanceof LaunchAgentError) {
      writeError(`${err.message}\n`);
      return err.exitCode;
    }
    writeError(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    if (installSignalHandlers) {
      process.removeListener("SIGINT", onSigInt);
      process.removeListener("SIGTERM", onSigTerm);
    }
  }
}

if (import.meta.main) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exit(exitCode);
}
