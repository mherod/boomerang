import { randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher,
  type Stats,
} from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { EXIT_CODES, isSignalAbortReason, LaunchAgentError } from "./errors.ts";
import { createSystemLaunchctl, type LaunchctlClient } from "./launchctl.ts";
import {
  buildLaunchAgentPlist,
  type LaunchAgentProcessType,
  type LaunchAgentSessionType,
} from "./plist.ts";

export const DEFAULT_TIMEOUT_SECONDS = 300;
export const DEFAULT_LABEL_PREFIX = "local.oneshot";
export const DEFAULT_POLL_INTERVAL_MS = 100;
const LOG_CHUNK_SIZE = 65_536;
const LABEL_PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * POSIX `/bin/sh -c` wrapper executed by launchd.
 *
 * All user arguments are passed as separate `ProgramArguments` argv entries
 * rather than interpolated into shell source, eliminating shell-quoting bugs
 * and command-injection hazards. The exit code is written to a temp file and
 * moved atomically into place so the caller never observes a partial read.
 */
export const WRAPPER_SCRIPT = [
  "status=$1",
  "shift",
  '"$@"',
  "rc=$?",
  "printf '%s\\n' \"$rc\" > \"$status.tmp\" && /bin/mv -f \"$status.tmp\" \"$status\"",
  'exit "$rc"',
].join("\n");

export type OutputSink =
  | NodeJS.WritableStream
  | ((chunk: Uint8Array) => void | Promise<void>);

export interface RunViaLaunchAgentOptions {
  readonly target: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly resolveBaseDir?: string | undefined;
  readonly timeoutSeconds?: number | null | undefined;
  readonly keepLogs?: boolean | undefined;
  readonly verbose?: boolean | undefined;
  readonly labelPrefix?: string | undefined;
  readonly processType?: LaunchAgentProcessType | undefined;
  readonly limitLoadToSessionType?: LaunchAgentSessionType | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly stdout?: OutputSink | undefined;
  readonly stderr?: OutputSink | undefined;
  readonly log?: ((message: string) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly launchctl?: LaunchctlClient | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly tempBaseDir?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly uid?: number | undefined;
}

export interface RunViaLaunchAgentResult {
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly label: string;
  readonly service: string;
  readonly workDir: string | null;
}

type WaitOutcome =
  | { readonly kind: "exited"; readonly exitCode: number }
  | { readonly kind: "timeout" }
  | { readonly kind: "aborted" };

function defaultLog(message: string): void {
  process.stderr.write(`${message}\n`);
}

function getErrnoCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return undefined;
}

function validateExecutableFile(filePath: string): string {
  let realPath: string;
  try {
    realPath = realpathSync(filePath);
  } catch (err) {
    if (getErrnoCode(err) === "ENOENT") {
      throw new LaunchAgentError(
        "TARGET_NOT_FOUND",
        EXIT_CODES.NO_INPUT,
        `Executable not found: ${filePath}`,
        { cause: err },
      );
    }
    throw new LaunchAgentError(
      "TARGET_NOT_EXECUTABLE",
      EXIT_CODES.NOT_EXECUTABLE,
      `Cannot access executable "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  let stats: Stats;
  try {
    stats = statSync(realPath);
  } catch (err) {
    throw new LaunchAgentError(
      "TARGET_NOT_EXECUTABLE",
      EXIT_CODES.NOT_EXECUTABLE,
      `Cannot stat executable "${realPath}": ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  if (!stats.isFile()) {
    throw new LaunchAgentError(
      "TARGET_NOT_EXECUTABLE",
      EXIT_CODES.NOT_EXECUTABLE,
      `Not a regular file: ${realPath}`,
    );
  }

  try {
    accessSync(realPath, fsConstants.X_OK);
  } catch (err) {
    throw new LaunchAgentError(
      "TARGET_NOT_EXECUTABLE",
      EXIT_CODES.NOT_EXECUTABLE,
      `Not an executable file: ${realPath} (hint: run chmod +x)`,
      { cause: err },
    );
  }

  return realPath;
}

export function resolveExecutableTarget(target: string, resolveBaseDir: string): string {
  if (target.length === 0) {
    throw new LaunchAgentError(
      "INVALID_USAGE",
      EXIT_CODES.USAGE,
      "Target executable path cannot be empty.",
    );
  }

  const hasPathSeparator = target.includes("/") || target === "." || target === "..";
  const localCandidate = isAbsolute(target) ? target : resolve(resolveBaseDir, target);

  if (hasPathSeparator) {
    return validateExecutableFile(localCandidate);
  }

  try {
    lstatSync(localCandidate);
    return validateExecutableFile(localCandidate);
  } catch (err) {
    if (getErrnoCode(err) !== "ENOENT") {
      return validateExecutableFile(localCandidate);
    }
  }

  const resolvedFromPath = Bun.which(target);
  if (!resolvedFromPath) {
    throw new LaunchAgentError(
      "TARGET_NOT_FOUND",
      EXIT_CODES.NO_INPUT,
      `Executable not found: ${target}`,
    );
  }

  return validateExecutableFile(resolvedFromPath);
}

function validateWorkingDirectory(cwd: string): string {
  let realCwd: string;
  try {
    realCwd = realpathSync(cwd);
  } catch (err) {
    throw new LaunchAgentError(
      "INVALID_CWD",
      EXIT_CODES.NO_INPUT,
      `Working directory not found: ${cwd}`,
      { cause: err },
    );
  }

  const stats = statSync(realCwd);
  if (!stats.isDirectory()) {
    throw new LaunchAgentError(
      "INVALID_CWD",
      EXIT_CODES.USAGE,
      `Working directory is not a directory: ${realCwd}`,
    );
  }

  return realCwd;
}

function validateEnvironmentVariables(env: Readonly<Record<string, string>>): void {
  for (const [key, value] of Object.entries(env)) {
    if (key.length === 0 || key.includes("=") || key.includes("\0")) {
      throw new LaunchAgentError(
        "INVALID_USAGE",
        EXIT_CODES.USAGE,
        `Invalid environment variable name: "${key}"`,
      );
    }
    if (value.includes("\0")) {
      throw new LaunchAgentError(
        "INVALID_USAGE",
        EXIT_CODES.USAGE,
        `Environment variable "${key}" contains a NUL byte.`,
      );
    }
  }
}

function tryReadExitStatus(statusPath: string): number | null {
  let raw: string;
  try {
    raw = readFileSync(statusPath, "utf8");
  } catch (err) {
    if (getErrnoCode(err) === "ENOENT") {
      return null;
    }
    throw err;
  }

  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new LaunchAgentError(
      "INVALID_EXIT_STATUS",
      1,
      `Invalid exit status recorded in ${statusPath}: "${trimmed}"`,
    );
  }

  return Number.parseInt(trimmed, 10);
}

function resolveAbortExitCode(reason: unknown): number {
  if (isSignalAbortReason(reason)) {
    return reason.exitCode;
  }
  return EXIT_CODES.SIGINT;
}

function waitForExitStatus(
  workDir: string,
  statusPath: string,
  options: {
    readonly timeoutMs: number | null;
    readonly pollIntervalMs: number;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<WaitOutcome> {
  return new Promise<WaitOutcome>((resolveWait, rejectWait) => {
    let settled = false;
    let watcher: FSWatcher | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors during teardown.
        }
        watcher = null;
      }
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (outcome: WaitOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolveWait(outcome);
    };

    const fail = (err: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      rejectWait(err);
    };

    const checkStatus = (): boolean => {
      if (settled) {
        return true;
      }
      try {
        const code = tryReadExitStatus(statusPath);
        if (code !== null) {
          finish({ kind: "exited", exitCode: code });
          return true;
        }
      } catch (err) {
        fail(err);
        return true;
      }
      return false;
    };

    const onAbort = (): void => {
      if (checkStatus()) {
        return;
      }
      finish({ kind: "aborted" });
    };

    if (options.signal?.aborted) {
      onAbort();
      return;
    }

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      watcher = watch(workDir, () => {
        checkStatus();
      });
      watcher.on("error", () => {
        // Fallback polling continues if fs.watch encounters an error.
      });
    } catch {
      // Fallback polling handles environments where fs.watch is unavailable.
    }

    // Re-check immediately after attaching the watcher so a fast job that
    // finished before watch() attached is detected without waiting for a poll tick.
    if (checkStatus()) {
      return;
    }

    pollTimer = setInterval(() => {
      checkStatus();
    }, options.pollIntervalMs);

    if (options.timeoutMs !== null && options.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (checkStatus()) {
          return;
        }
        finish({ kind: "timeout" });
      }, options.timeoutMs);
    }
  });
}

async function writeChunk(sink: OutputSink, chunk: Uint8Array): Promise<boolean> {
  if (typeof sink === "function") {
    await sink(chunk);
    return true;
  }

  return new Promise<boolean>((resolveWrite, rejectWrite) => {
    let settled = false;

    const cleanup = (): void => {
      sink.removeListener("error", onError);
      sink.removeListener("drain", onDrain);
    };

    const onError = (err: NodeJS.ErrnoException): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (err.code === "EPIPE") {
        resolveWrite(false);
        return;
      }
      rejectWrite(err);
    };

    const onDrain = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolveWrite(true);
    };

    sink.once("error", onError);
    const canContinue = sink.write(chunk);
    if (canContinue && !settled) {
      settled = true;
      cleanup();
      resolveWrite(true);
    } else if (!settled) {
      sink.once("drain", onDrain);
    }
  });
}

async function flushLogFile(filePath: string, sink: OutputSink): Promise<void> {
  let handle: FileHandle;
  try {
    handle = await open(filePath, "r");
  } catch (err) {
    if (getErrnoCode(err) === "ENOENT") {
      return;
    }
    throw err;
  }

  const buffer = new Uint8Array(LOG_CHUNK_SIZE);
  try {
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }
      // Copy slice so sinks that retain chunk references cannot see later overwrites.
      const keepWriting = await writeChunk(sink, buffer.slice(0, bytesRead));
      if (!keepWriting) {
        break;
      }
    }
  } finally {
    await handle.close();
  }
}

export async function runViaLaunchAgent(
  options: RunViaLaunchAgentOptions,
): Promise<RunViaLaunchAgentResult> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    throw new LaunchAgentError(
      "UNSUPPORTED_PLATFORM",
      EXIT_CODES.USAGE,
      `launchd LaunchAgents are only supported on macOS (current platform: ${platform}).`,
    );
  }

  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined || !Number.isInteger(uid) || uid < 0) {
    throw new LaunchAgentError(
      "UNSUPPORTED_PLATFORM",
      EXIT_CODES.USAGE,
      "Unable to determine numeric user ID.",
    );
  }

  if (uid === 0) {
    throw new LaunchAgentError(
      "ROOT_USER",
      EXIT_CODES.NO_PERM,
      "Run this as the logged-in user, not with sudo.",
    );
  }

  const labelPrefix = options.labelPrefix ?? DEFAULT_LABEL_PREFIX;
  if (!LABEL_PREFIX_PATTERN.test(labelPrefix)) {
    throw new LaunchAgentError(
      "INVALID_USAGE",
      EXIT_CODES.USAGE,
      `Invalid label prefix "${labelPrefix}": use only ASCII letters, digits, '.', '-', and '_'.`,
    );
  }

  const timeoutSeconds =
    options.timeoutSeconds === undefined ? DEFAULT_TIMEOUT_SECONDS : options.timeoutSeconds;
  if (timeoutSeconds !== null && (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0)) {
    throw new LaunchAgentError(
      "INVALID_USAGE",
      EXIT_CODES.USAGE,
      `Invalid timeout value: ${String(timeoutSeconds)} (expected a non-negative number of seconds).`,
    );
  }

  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new LaunchAgentError(
      "INVALID_USAGE",
      EXIT_CODES.USAGE,
      `Invalid poll interval: ${String(pollIntervalMs)}ms (expected a positive number).`,
    );
  }

  const resolveBaseDir = options.resolveBaseDir ?? process.cwd();
  const resolvedTarget = resolveExecutableTarget(options.target, resolveBaseDir);
  const resolvedCwd = validateWorkingDirectory(options.cwd ?? process.cwd());

  if (options.env) {
    validateEnvironmentVariables(options.env);
  }

  const keepLogs = options.keepLogs ?? false;
  const verbose = options.verbose ?? false;
  const log = options.log ?? defaultLog;
  const stdoutSink = options.stdout ?? process.stdout;
  const stderrSink = options.stderr ?? process.stderr;
  const launchctl = options.launchctl ?? createSystemLaunchctl();
  const args = options.args ?? [];

  const uniqueId = randomUUID().replaceAll("-", "");
  const label = `${labelPrefix}.${uniqueId}`;
  const domain = `gui/${uid}`;
  const service = `${domain}/${label}`;

  const baseTmpDir = realpathSync(options.tempBaseDir ?? tmpdir());
  const workDir = realpathSync(mkdtempSync(join(baseTmpDir, "oneshot-agent-")));
  chmodSync(workDir, 0o700);

  const plistPath = join(workDir, "agent.plist");
  const statusPath = join(workDir, "exit-status");
  const stdoutPath = join(workDir, "stdout.log");
  const stderrPath = join(workDir, "stderr.log");

  let bootstrapped = false;
  let exitCode = 1;
  let timedOut = false;
  let aborted = false;

  try {
    const plistContent = buildLaunchAgentPlist({
      label,
      programArguments: [
        "/bin/sh",
        "-c",
        WRAPPER_SCRIPT,
        "oneshot",
        statusPath,
        resolvedTarget,
        ...args,
      ],
      workingDirectory: resolvedCwd,
      standardOutPath: stdoutPath,
      standardErrorPath: stderrPath,
      runAtLoad: false,
      keepAlive: false,
      processType: options.processType ?? "Interactive",
      limitLoadToSessionType: options.limitLoadToSessionType ?? "Aqua",
      ...(options.env && Object.keys(options.env).length > 0
        ? { environmentVariables: options.env }
        : {}),
    });

    writeFileSync(plistPath, plistContent, { encoding: "utf8", mode: 0o600 });
    chmodSync(plistPath, 0o600);

    if (options.signal?.aborted) {
      aborted = true;
      exitCode = resolveAbortExitCode(options.signal.reason);
      return {
        exitCode,
        timedOut,
        aborted,
        label,
        service,
        workDir: keepLogs ? workDir : null,
      };
    }

    await launchctl.bootstrap(domain, plistPath);
    bootstrapped = true;

    await launchctl.kickstart(service);

    if (verbose) {
      log(`Started ${label} via launchd (${service}); waiting for completion...`);
    }

    const timeoutMs =
      timeoutSeconds === null || timeoutSeconds === 0 ? null : Math.round(timeoutSeconds * 1000);

    const outcome = await waitForExitStatus(workDir, statusPath, {
      timeoutMs,
      pollIntervalMs,
      signal: options.signal,
    });

    if (outcome.kind === "exited") {
      exitCode = outcome.exitCode;
    } else if (outcome.kind === "timeout") {
      timedOut = true;
      exitCode = EXIT_CODES.TIMEOUT;
      log(`Timed out after ${timeoutSeconds}s`);
    } else {
      aborted = true;
      exitCode = resolveAbortExitCode(options.signal?.reason);
    }
  } finally {
    if (bootstrapped) {
      try {
        const bootoutResult = await launchctl.bootout(service);
        if (bootoutResult.exitCode !== 0 && verbose) {
          const detail =
            bootoutResult.stderr.trim() ||
            bootoutResult.stdout.trim() ||
            `exit code ${bootoutResult.exitCode}`;
          log(`Warning: launchctl bootout ${service} returned ${bootoutResult.exitCode}: ${detail}`);
        }
      } catch (err) {
        if (verbose) {
          log(
            `Warning: launchctl bootout ${service} failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    try {
      await flushLogFile(stdoutPath, stdoutSink);
    } catch (err) {
      if (verbose) {
        log(`Warning: failed to flush stdout log: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    try {
      await flushLogFile(stderrPath, stderrSink);
    } catch (err) {
      if (verbose) {
        log(`Warning: failed to flush stderr log: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (keepLogs) {
      log(`Temporary files retained in: ${workDir}`);
    } else {
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  if (verbose && !timedOut && !aborted) {
    log(`Finished ${label} with exit code ${exitCode}; agent unloaded.`);
  }

  return {
    exitCode,
    timedOut,
    aborted,
    label,
    service,
    workDir: keepLogs ? workDir : null,
  };
}
