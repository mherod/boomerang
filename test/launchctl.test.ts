import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSystemLaunchctl, LaunchAgentError, runCli } from "../src/index.ts";

describe("launchctl diagnostics", () => {
  let fixtureDir: string;

  beforeEach(() => {
    fixtureDir = mkdtempSync(join(tmpdir(), "unsandbox-launchctl-"));
  });

  afterEach(() => {
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  function fakeLaunchctl(body: string): string {
    const binaryPath = join(fixtureDir, "launchctl");
    writeFileSync(binaryPath, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return binaryPath;
  }

  test("explains an ambiguous bootstrap failure without recommending root", async () => {
    const client = createSystemLaunchctl(fakeLaunchctl(`
printf '%s\n' 'Bootstrap failed: 5: Input/output error' 'Try re-running the command as root for richer errors.' >&2
exit 5
`));

    const error = await client.bootstrap("gui/501", "/tmp/agent.plist").catch((err) => err);

    expect(error).toBeInstanceOf(LaunchAgentError);
    expect(error.code).toBe("LAUNCHCTL_FAILED");
    expect(error.exitCode).toBe(5);
    expect(error.message).toContain("Bootstrap failed: 5: Input/output error");
    expect(error.message).toContain("Exit 5 alone does not identify the cause");
    expect(error.message).toContain("host's approval flow");
    expect(error.message).toContain("--keep-logs");
    expect(error.message).not.toContain("Try re-running the command as root");
  });

  test("preserves a permission error and its exit code", async () => {
    const client = createSystemLaunchctl(fakeLaunchctl(`
printf '%s\n' 'Operation not permitted' >&2
exit 1
`));

    const error = await client.bootstrap("gui/501", "/tmp/agent.plist").catch((err) => err);

    expect(error.exitCode).toBe(1);
    expect(error.message).toContain("Operation not permitted");
    expect(error.message).toContain("logged-in macOS GUI session");
    expect(error.message).toContain("host's approval flow");
    expect(error.message).not.toContain("Exit 5");
  });

  test("preserves unrelated kickstart output without bootstrap advice", async () => {
    const client = createSystemLaunchctl(fakeLaunchctl(`
printf '%s\n' 'Could not find service; root cause unknown'
exit 113
`));

    await expect(client.kickstart("gui/501/local.test")).rejects.toMatchObject({
      exitCode: 113,
      message:
        "launchctl kickstart gui/501/local.test failed (exit 113): Could not find service; root cause unknown",
    });
  });

  test("still reports a failed command when it emits no diagnostic", async () => {
    const client = createSystemLaunchctl(fakeLaunchctl("exit 3"));

    await expect(client.kickstart("gui/501/local.test")).rejects.toMatchObject({
      exitCode: 3,
      message: "launchctl kickstart gui/501/local.test failed with exit code 3",
    });
  });

  test("leaves successful commands and bootout results unchanged", async () => {
    const client = createSystemLaunchctl(fakeLaunchctl(`
if [ "$1" = bootout ]; then
  printf '%s\n' 'Could not find service' >&2
  exit 113
fi
exit 0
`));

    await client.bootstrap("gui/501", "/tmp/agent.plist");
    await client.kickstart("gui/501/local.test");
    expect(await client.bootout("gui/501/local.test")).toEqual({
      exitCode: 113,
      stdout: "",
      stderr: "Could not find service\n",
    });
  });

  test("CLI prints bootstrap guidance to stderr and returns the original status", async () => {
    const client = createSystemLaunchctl(fakeLaunchctl(`
printf '%s\n' 'Bootstrap failed: 5: Input/output error' >&2
exit 5
`));
    let stdout = "";
    let stderr = "";

    const code = await runCli(["/bin/echo", "hello"], {
      env: {},
      platform: "darwin",
      uid: 501,
      launchctl: client,
      installSignalHandlers: false,
      writeInfo: (text) => { stdout += text; },
      writeError: (text) => { stderr += text; },
    });

    expect(code).toBe(5);
    expect(stdout).toBe("");
    expect(stderr).toContain("Input/output error");
    expect(stderr).toContain("host's approval flow");
  });
});
