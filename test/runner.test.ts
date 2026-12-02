import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXIT_CODES,
  LaunchAgentError,
  runCli,
  runViaLaunchAgent,
  type LaunchctlClient,
  type LaunchctlCommandResult,
} from "../src/index.ts";

interface ParsedAgentPlist {
  Label: string;
  ProgramArguments: string[];
  WorkingDirectory: string;
  RunAtLoad: boolean;
  KeepAlive: boolean;
  ProcessType: string;
  LimitLoadToSessionType: string;
  StandardOutPath: string;
  StandardErrorPath: string;
  EnvironmentVariables?: Record<string, string>;
}

interface SpawnedProcess {
  kill(signal?: number | NodeJS.Signals): void;
  readonly exited: Promise<number>;
}

interface MockJobRecord {
  domain: string;
  service: string;
  plistPath: string;
  plistMode: number;
  workDirMode: number;
  plist: ParsedAgentPlist;
  proc: SpawnedProcess | null;
}

class FakeLaunchd implements LaunchctlClient {
  readonly calls: string[] = [];
  readonly jobs = new Map<string, MockJobRecord>();
  failBootstrap = false;
  failKickstart = false;
  bootoutExitCode = 0;

  async bootstrap(domain: string, plistPath: string): Promise<void> {
    this.calls.push(`bootstrap ${domain}`);
    if (this.failBootstrap) {
      throw new LaunchAgentError("LAUNCHCTL_FAILED", 5, "simulated bootstrap failure");
    }

    // Validate & parse the generated plist with Apple's real plutil.
    const convert = Bun.spawn(["/usr/bin/plutil", "-convert", "json", "-o", "-", plistPath], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [jsonText, stderr, code] = await Promise.all([
      new Response(convert.stdout).text(),
      new Response(convert.stderr).text(),
      convert.exited,
    ]);
    if (code !== 0) {
      throw new Error(`Invalid plist generated at ${plistPath}: ${stderr}`);
    }

    const plist = JSON.parse(jsonText) as ParsedAgentPlist;
    const service = `${domain}/${plist.Label}`;
    const plistMode = statSync(plistPath).mode & 0o777;
    const workDirMode = statSync(join(plistPath, "..")).mode & 0o777;

    this.jobs.set(service, {
      domain,
      service,
      plistPath,
      plistMode,
      workDirMode,
      plist,
      proc: null,
    });
  }

  async kickstart(service: string): Promise<void> {
    this.calls.push(`kickstart ${service}`);
    if (this.failKickstart) {
      throw new LaunchAgentError("LAUNCHCTL_FAILED", 113, "simulated kickstart failure");
    }

    const job = this.jobs.get(service);
    if (!job) {
      throw new LaunchAgentError("LAUNCHCTL_FAILED", 113, `Service not bootstrapped: ${service}`);
    }

    // Spawn the exact ProgramArguments with launchd-like clean environment + stdout/stderr files.
    const env: Record<string, string> = {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      ...(job.plist.EnvironmentVariables ?? {}),
    };

    const proc = Bun.spawn(job.plist.ProgramArguments, {
      cwd: job.plist.WorkingDirectory,
      env,
      stdin: "ignore",
      stdout: Bun.file(job.plist.StandardOutPath),
      stderr: Bun.file(job.plist.StandardErrorPath),
    });
    job.proc = proc;
  }

  async bootout(service: string): Promise<LaunchctlCommandResult> {
    this.calls.push(`bootout ${service}`);
    const job = this.jobs.get(service);
    if (job?.proc) {
      try {
        job.proc.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
      await job.proc.exited;
    }

    return {
      exitCode: this.bootoutExitCode,
      stdout: "",
      stderr: this.bootoutExitCode === 0 ? "" : "Could not find service",
    };
  }
}

function collectBytes(): {
  sink: (chunk: Uint8Array) => void;
  toUint8Array: () => Uint8Array;
  toText: () => string;
} {
  const chunks: Uint8Array[] = [];
  return {
    sink(chunk: Uint8Array) {
      chunks.push(chunk);
    },
    toUint8Array() {
      const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return out;
    },
    toText() {
      return new TextDecoder().decode(this.toUint8Array());
    },
  };
}

function makeExecutableScript(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, body, { encoding: "utf8", mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

describe("runViaLaunchAgent", () => {
  let fixtureDir: string;

  beforeEach(() => {
    fixtureDir = realpathSync(mkdtempSync(join(tmpdir(), "unsandbox-fixture-")));
  });

  afterEach(() => {
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  test("executes script, propagates exit code, forwards stdout/stderr, and cleans up", async () => {
    const script = makeExecutableScript(
      fixtureDir,
      "hello.sh",
      `#!/bin/sh
echo "stdout: $1 | $2"
echo "cwd: $(pwd)"
echo "stderr message" >&2
exit 7
`,
    );

    const launchd = new FakeLaunchd();
    const stdout = collectBytes();
    const stderr = collectBytes();
    const logs: string[] = [];

    const result = await runViaLaunchAgent({
      target: script,
      args: ["arg with spaces", `quotes " ' & $(echo nope); rm -rf /`],
      cwd: fixtureDir,
      uid: 501,
      platform: "darwin",
      launchctl: launchd,
      stdout: stdout.sink,
      stderr: stderr.sink,
      log: (m) => logs.push(m),
      tempBaseDir: fixtureDir,
    });

    expect(result.exitCode).toBe(7);
    expect(result.timedOut).toBe(false);
    expect(result.aborted).toBe(false);
    expect(result.workDir).toBeNull();
    expect(result.service).toBe(`gui/501/${result.label}`);

    expect(stdout.toText()).toBe(
      `stdout: arg with spaces | quotes " ' & $(echo nope); rm -rf /\ncwd: ${fixtureDir}\n`,
    );
    expect(stderr.toText()).toBe("stderr message\n");
    // Quiet by default (no lifecycle chatter when verbose is false).
    expect(logs).toEqual([]);

    // Exact lifecycle: bootstrap -> kickstart -> bootout (never enable/disable).
    expect(launchd.calls).toEqual([
      "bootstrap gui/501",
      `kickstart ${result.service}`,
      `bootout ${result.service}`,
    ]);

    const job = launchd.jobs.get(result.service)!;
    expect(job.plistMode).toBe(0o600);
    expect(job.workDirMode).toBe(0o700);
    expect(job.plist.RunAtLoad).toBe(false);
    expect(job.plist.KeepAlive).toBe(false);
    expect(job.plist.ProcessType).toBe("Interactive");
    expect(job.plist.LimitLoadToSessionType).toBe("Aqua");
    expect(job.plist.WorkingDirectory).toBe(fixtureDir);
    // Plist was in temp dir (never ~/Library/LaunchAgents) and was removed on cleanup.
    expect(job.plistPath.startsWith(fixtureDir)).toBe(true);
    expect(existsSync(join(job.plistPath, ".."))).toBe(false);
  });

  test("preserves raw binary stdout/stderr across multiple 64 KiB chunks", async () => {
    const expected = new Uint8Array(150_000);
    for (let i = 0; i < expected.length; i++) {
      expected[i] = i % 256;
    }
    const binFile = join(fixtureDir, "payload.bin");
    writeFileSync(binFile, expected);

    const script = makeExecutableScript(
      fixtureDir,
      "emit-bin.sh",
      `#!/bin/sh
/bin/cat "$1"
`,
    );

    const launchd = new FakeLaunchd();
    const stdout = collectBytes();

    const result = await runViaLaunchAgent({
      target: script,
      args: [binFile],
      cwd: fixtureDir,
      uid: 501,
      platform: "darwin",
      launchctl: launchd,
      stdout: stdout.sink,
      stderr: collectBytes().sink,
      tempBaseDir: fixtureDir,
    });

    expect(result.exitCode).toBe(0);
    expect(stdout.toUint8Array()).toEqual(expected);
  });

  test("passes optional env vars and resolves bare executable names via PATH", async () => {
    const launchd = new FakeLaunchd();
    const stdout = collectBytes();

    const result = await runViaLaunchAgent({
      target: "printenv",
      args: ["CUSTOM_TOKEN"],
      cwd: fixtureDir,
      env: { CUSTOM_TOKEN: "hello-launchd" },
      uid: 501,
      platform: "darwin",
      launchctl: launchd,
      stdout: stdout.sink,
      stderr: collectBytes().sink,
      tempBaseDir: fixtureDir,
    });

    expect(result.exitCode).toBe(0);
    expect(stdout.toText()).toBe("hello-launchd\n");
  });

  test("enforces timeout, returns 124, boots out job, and flushes partial logs", async () => {
    const script = makeExecutableScript(
      fixtureDir,
      "slow.sh",
      `#!/bin/sh
echo "before sleep"
/bin/sleep 30
echo "after sleep"
`,
    );

    const launchd = new FakeLaunchd();
    const stdout = collectBytes();
    const stderr = collectBytes();
    const logs: string[] = [];

    const result = await runViaLaunchAgent({
      target: script,
      cwd: fixtureDir,
      timeoutSeconds: 0.2,
      pollIntervalMs: 25,
      uid: 501,
      platform: "darwin",
      launchctl: launchd,
      stdout: stdout.sink,
      stderr: stderr.sink,
      log: (m) => logs.push(m),
      tempBaseDir: fixtureDir,
    });

    expect(result.timedOut).toBe(true);
    expect(result.aborted).toBe(false);
    expect(result.exitCode).toBe(EXIT_CODES.TIMEOUT);
    expect(stdout.toText()).toContain("before sleep");
    expect(stdout.toText()).not.toContain("after sleep");
    expect(logs.some((line) => line.includes("Timed out after 0.2s"))).toBe(true);
    expect(launchd.calls).toContain(`bootout ${result.service}`);
  });

  test("handles AbortSignal with signal exit code and cleans up via bootout", async () => {
    const script = makeExecutableScript(
      fixtureDir,
      "wait.sh",
      `#!/bin/sh
echo "running"
/bin/sleep 30
`,
    );

    const launchd = new FakeLaunchd();
    const stdout = collectBytes();
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort({ signal: "SIGTERM", exitCode: EXIT_CODES.SIGTERM });
    }, 100);

    const result = await runViaLaunchAgent({
      target: script,
      cwd: fixtureDir,
      timeoutSeconds: 30,
      pollIntervalMs: 25,
      signal: controller.signal,
      uid: 501,
      platform: "darwin",
      launchctl: launchd,
      stdout: stdout.sink,
      stderr: collectBytes().sink,
      tempBaseDir: fixtureDir,
    });

    expect(result.aborted).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(EXIT_CODES.SIGTERM);
    expect(launchd.calls).toContain(`bootout ${result.service}`);
  });

  test("retains temp workspace and logs path when keepLogs is true", async () => {
    const script = makeExecutableScript(
      fixtureDir,
      "ok.sh",
      `#!/bin/sh
echo "kept"
`,
    );

    const launchd = new FakeLaunchd();
    const logs: string[] = [];

    const result = await runViaLaunchAgent({
      target: script,
      cwd: fixtureDir,
      keepLogs: true,
      verbose: true,
      uid: 501,
      platform: "darwin",
      launchctl: launchd,
      stdout: collectBytes().sink,
      stderr: collectBytes().sink,
      log: (m) => logs.push(m),
      tempBaseDir: fixtureDir,
    });

    expect(result.exitCode).toBe(0);
    expect(result.workDir).not.toBeNull();
    expect(existsSync(join(result.workDir!, "agent.plist"))).toBe(true);
    expect(existsSync(join(result.workDir!, "exit-status"))).toBe(true);
    expect(readFileSync(join(result.workDir!, "stdout.log"), "utf8")).toBe("kept\n");
    expect(logs.some((line) => line.includes("Temporary files retained in:"))).toBe(true);
    expect(logs.some((line) => line.includes("Started "))).toBe(true);
    expect(logs.some((line) => line.includes("Finished "))).toBe(true);
  });

  test("boots out and cleans up temp dir if kickstart fails", async () => {
    const script = makeExecutableScript(fixtureDir, "ok.sh", "#!/bin/sh\nexit 0\n");
    const launchd = new FakeLaunchd();
    launchd.failKickstart = true;

    await expect(
      runViaLaunchAgent({
        target: script,
        cwd: fixtureDir,
        uid: 501,
        platform: "darwin",
        launchctl: launchd,
        tempBaseDir: fixtureDir,
      }),
    ).rejects.toThrow(LaunchAgentError);

    expect(launchd.calls.length).toBe(3);
    expect(launchd.calls[0]).toBe("bootstrap gui/501");
    expect(launchd.calls[1]).toMatch(/^kickstart gui\/501\/local\.oneshot\./);
    expect(launchd.calls[2]).toMatch(/^bootout gui\/501\/local\.oneshot\./);

    const [job] = [...launchd.jobs.values()];
    expect(existsSync(join(job!.plistPath, ".."))).toBe(false);
  });

  test("non-zero bootout does not mask payload exit code", async () => {
    const script = makeExecutableScript(fixtureDir, "ok.sh", "#!/bin/sh\nexit 23\n");
    const launchd = new FakeLaunchd();
    launchd.bootoutExitCode = 113;

    const result = await runViaLaunchAgent({
      target: script,
      cwd: fixtureDir,
      uid: 501,
      platform: "darwin",
      launchctl: launchd,
      stdout: collectBytes().sink,
      stderr: collectBytes().sink,
      tempBaseDir: fixtureDir,
    });

    expect(result.exitCode).toBe(23);
  });

  test("validates platform, root uid, missing/non-executable targets, broken symlinks, and cwd", async () => {
    const script = makeExecutableScript(fixtureDir, "ok.sh", "#!/bin/sh\nexit 0\n");
    const nonExec = join(fixtureDir, "not-exec.sh");
    writeFileSync(nonExec, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
    chmodSync(nonExec, 0o644);
    const brokenLink = join(fixtureDir, "broken.sh");
    symlinkSync(join(fixtureDir, "does-not-exist.sh"), brokenLink);

    const launchd = new FakeLaunchd();

    const cases: Array<[string, Parameters<typeof runViaLaunchAgent>[0], number]> = [
      [
        "non-darwin platform",
        { target: script, platform: "linux", uid: 501, launchctl: launchd },
        EXIT_CODES.USAGE,
      ],
      [
        "root user",
        { target: script, platform: "darwin", uid: 0, launchctl: launchd },
        EXIT_CODES.NO_PERM,
      ],
      [
        "missing target",
        {
          target: join(fixtureDir, "missing.sh"),
          platform: "darwin",
          uid: 501,
          launchctl: launchd,
        },
        EXIT_CODES.NO_INPUT,
      ],
      [
        "non-executable local file",
        { target: nonExec, platform: "darwin", uid: 501, launchctl: launchd },
        EXIT_CODES.NOT_EXECUTABLE,
      ],
      [
        "directory as target",
        { target: fixtureDir, platform: "darwin", uid: 501, launchctl: launchd },
        EXIT_CODES.NOT_EXECUTABLE,
      ],
      [
        "broken symlink",
        {
          target: "broken.sh",
          resolveBaseDir: fixtureDir,
          platform: "darwin",
          uid: 501,
          launchctl: launchd,
        },
        EXIT_CODES.NO_INPUT,
      ],
      [
        "missing cwd",
        {
          target: script,
          cwd: join(fixtureDir, "no-such-dir"),
          platform: "darwin",
          uid: 501,
          launchctl: launchd,
        },
        EXIT_CODES.NO_INPUT,
      ],
      [
        "invalid label prefix",
        {
          target: script,
          labelPrefix: "bad/prefix",
          platform: "darwin",
          uid: 501,
          launchctl: launchd,
        },
        EXIT_CODES.USAGE,
      ],
    ];

    for (const [name, opts, expectedCode] of cases) {
      try {
        await runViaLaunchAgent(opts);
        throw new Error(`Expected case "${name}" to fail`);
      } catch (err) {
        if (!(err instanceof LaunchAgentError)) {
          throw new Error(`Case "${name}" threw non-LaunchAgentError: ${String(err)}`);
        }
        expect(err.exitCode).toBe(expectedCode);
      }
    }

    // Never invoked launchctl when validation failed.
    expect(launchd.calls).toEqual([]);
  });

  test("runCli resolves relative target against caller cwd even when --cwd overrides job WorkingDirectory", async () => {
    const script = makeExecutableScript(
      fixtureDir,
      "relative-script.sh",
      `#!/bin/sh
echo "job_cwd=$(pwd)"
echo "arg1=$1"
`,
    );
    expect(existsSync(script)).toBe(true);

    const realSubDir = realpathSync(mkdtempSync(join(fixtureDir, "sub-")));

    const launchd = new FakeLaunchd();
    const stdout = collectBytes();
    let stderrText = "";

    const exitCode = await runCli(
      ["--cwd", realSubDir, "./relative-script.sh", "--target-flag"],
      {
        env: {},
        cwd: fixtureDir,
        uid: 501,
        platform: "darwin",
        launchctl: launchd,
        stdout: stdout.sink,
        stderr: collectBytes().sink,
        writeError: (text) => {
          stderrText += text;
        },
        installSignalHandlers: false,
      },
    );

    expect(exitCode).toBe(0);
    expect(stderrText).toBe("");
    expect(stdout.toText()).toBe(`job_cwd=${realSubDir}\narg1=--target-flag\n`);
  });
});
