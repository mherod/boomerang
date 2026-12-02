import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLaunchAgentPlist, escapeXml, LaunchAgentError, serializePlist } from "../src/index.ts";

async function parseWithPlutil(xml: string): Promise<Record<string, unknown>> {
  const dir = mkdtempSync(join(tmpdir(), "plist-test-"));
  const file = join(dir, "test.plist");
  try {
    writeFileSync(file, xml, "utf8");

    const lint = Bun.spawn(["/usr/bin/plutil", "-lint", file], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [lintOut, lintErr, lintCode] = await Promise.all([
      new Response(lint.stdout).text(),
      new Response(lint.stderr).text(),
      lint.exited,
    ]);
    if (lintCode !== 0) {
      throw new Error(`plutil -lint failed (${lintCode}): ${lintOut} ${lintErr}`);
    }

    const convert = Bun.spawn(["/usr/bin/plutil", "-convert", "json", "-o", "-", file], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [jsonText, convertErr, convertCode] = await Promise.all([
      new Response(convert.stdout).text(),
      new Response(convert.stderr).text(),
      convert.exited,
    ]);
    if (convertCode !== 0) {
      throw new Error(`plutil -convert json failed (${convertCode}): ${convertErr}`);
    }
    return JSON.parse(jsonText) as Record<string, unknown>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("plist serialization", () => {
  test("escapes all XML special characters accurately", () => {
    expect(escapeXml(`a & b < c > d "e" 'f'`)).toBe(
      "a &amp; b &lt; c &gt; d &quot;e&quot; &apos;f&apos;",
    );
  });

  test("rejects control characters invalid in XML 1.0 and unpaired surrogates", () => {
    expect(() => escapeXml("hello\x00world")).toThrow(LaunchAgentError);
    expect(() => escapeXml("hello\x07bell")).toThrow(LaunchAgentError);
    expect(() => escapeXml("bad\uD800surrogate")).toThrow(LaunchAgentError);
    expect(() => escapeXml("bad\uDC00surrogate")).toThrow(LaunchAgentError);

    // Legal whitespace and full astral Unicode characters pass cleanly.
    expect(escapeXml("tab\tline\nreturn\r🚀")).toBe("tab\tline\nreturn\r🚀");
  });

  test("serializes primitives, arrays, nested dicts, and skips undefined keys", () => {
    const xml = serializePlist({
      str: "value",
      int: 42,
      real: 3.5,
      yes: true,
      no: false,
      emptyArr: [],
      emptyDict: {},
      skipped: undefined,
      nested: { items: ["a", "b"] },
    });

    expect(xml).toContain("<integer>42</integer>");
    expect(xml).toContain("<real>3.5</real>");
    expect(xml).toContain("<true/>");
    expect(xml).toContain("<false/>");
    expect(xml).toContain("<array/>");
    expect(xml).toContain("<dict/>");
    expect(xml).not.toContain("skipped");
  });

  test("rejects non-finite numbers", () => {
    expect(() => serializePlist({ bad: Number.NaN })).toThrow(LaunchAgentError);
    expect(() => serializePlist({ bad: Number.POSITIVE_INFINITY })).toThrow(LaunchAgentError);
  });

  test("produces macOS plutil-valid LaunchAgent plist with XML-tricky arguments", async () => {
    const trickyArgs = [
      "/bin/sh",
      "-c",
      'echo "hi" && echo \'bye\' <tag> & $HOME',
      "oneshot",
      "/tmp/a & b/exit-status",
      "/tmp/target's script.sh",
      "line1\nline2\t🚀",
      "$(touch /tmp/nope)",
    ];

    const xml = buildLaunchAgentPlist({
      label: "local.oneshot.abc123",
      programArguments: trickyArgs,
      workingDirectory: "/tmp/dir & <work>",
      standardOutPath: "/tmp/out.log",
      standardErrorPath: "/tmp/err.log",
      environmentVariables: {
        GREETING: `hello & "world" <1>`,
      },
    });

    const parsed = await parseWithPlutil(xml);
    expect(parsed).toEqual({
      Label: "local.oneshot.abc123",
      ProgramArguments: trickyArgs,
      WorkingDirectory: "/tmp/dir & <work>",
      RunAtLoad: false,
      KeepAlive: false,
      ProcessType: "Interactive",
      LimitLoadToSessionType: "Aqua",
      StandardOutPath: "/tmp/out.log",
      StandardErrorPath: "/tmp/err.log",
      EnvironmentVariables: {
        GREETING: `hello & "world" <1>`,
      },
    });
  });

  test("omits EnvironmentVariables when empty or undefined", async () => {
    const xml = buildLaunchAgentPlist({
      label: "local.oneshot.clean",
      programArguments: ["/bin/echo", "hi"],
      workingDirectory: "/tmp",
      standardOutPath: "/tmp/out.log",
      standardErrorPath: "/tmp/err.log",
      environmentVariables: {},
    });

    const parsed = await parseWithPlutil(xml);
    expect("EnvironmentVariables" in parsed).toBe(false);
  });
});
