import { EXIT_CODES, LaunchAgentError } from "./errors.ts";

export type PlistPrimitive = string | number | boolean;

export type PlistValue =
  | PlistPrimitive
  | readonly PlistValue[]
  | { readonly [key: string]: PlistValue | undefined };

export type LaunchAgentProcessType = "Standard" | "Background" | "Adaptive" | "Interactive";

export type LaunchAgentSessionType =
  | "Aqua"
  | "Background"
  | "LoginWindow"
  | "StandardIO"
  | "System";

export interface LaunchAgentPlistSpec {
  readonly label: string;
  readonly programArguments: readonly string[];
  readonly workingDirectory: string;
  readonly standardOutPath: string;
  readonly standardErrorPath: string;
  readonly runAtLoad?: boolean;
  readonly keepAlive?: boolean;
  readonly processType?: LaunchAgentProcessType;
  readonly limitLoadToSessionType?: LaunchAgentSessionType;
  readonly environmentVariables?: Readonly<Record<string, string>>;
}

// XML 1.0 forbids C0 controls other than TAB (0x09), LF (0x0A), CR (0x0D),
// as well as the noncharacters U+FFFE and U+FFFF.
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional XML 1.0 validation
const INVALID_XML_1_0_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/;

function assertValidXmlString(value: string, context: string): void {
  if (INVALID_XML_1_0_CHARS.test(value)) {
    throw new LaunchAgentError(
      "INVALID_PLIST_VALUE",
      EXIT_CODES.USAGE,
      `Plist ${context} contains control characters invalid in XML 1.0.`,
    );
  }

  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      throw new LaunchAgentError(
        "INVALID_PLIST_VALUE",
        EXIT_CODES.USAGE,
        `Plist ${context} contains an unpaired Unicode surrogate.`,
      );
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      throw new LaunchAgentError(
        "INVALID_PLIST_VALUE",
        EXIT_CODES.USAGE,
        `Plist ${context} contains an unpaired Unicode surrogate.`,
      );
    }
  }
}

export function escapeXml(value: string, context = "string"): string {
  assertValidXmlString(value, context);
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function serializeValue(value: PlistValue, indentLevel: number): string {
  const indent = "  ".repeat(indentLevel);

  if (typeof value === "string") {
    return `${indent}<string>${escapeXml(value, "string value")}</string>`;
  }

  if (typeof value === "boolean") {
    return `${indent}<${value ? "true" : "false"}/>`;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new LaunchAgentError(
        "INVALID_PLIST_VALUE",
        EXIT_CODES.USAGE,
        `Plist numeric value must be finite (received ${String(value)}).`,
      );
    }
    if (Number.isSafeInteger(value)) {
      return `${indent}<integer>${value}</integer>`;
    }
    return `${indent}<real>${value}</real>`;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return `${indent}<array/>`;
    }
    const items = value.map((item) => serializeValue(item, indentLevel + 1)).join("\n");
    return `${indent}<array>\n${items}\n${indent}</array>`;
  }

  const entries = Object.entries(value).filter(
    (entry): entry is [string, PlistValue] => entry[1] !== undefined,
  );
  if (entries.length === 0) {
    return `${indent}<dict/>`;
  }

  const childIndent = "  ".repeat(indentLevel + 1);
  const body = entries
    .map(
      ([key, childValue]) =>
        `${childIndent}<key>${escapeXml(key, `dictionary key "${key}"`)}</key>\n${serializeValue(
          childValue,
          indentLevel + 1,
        )}`,
    )
    .join("\n");

  return `${indent}<dict>\n${body}\n${indent}</dict>`;
}

export function serializePlist(root: PlistValue): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    serializeValue(root, 0),
    "</plist>",
    "",
  ].join("\n");
}

export function buildLaunchAgentPlist(spec: LaunchAgentPlistSpec): string {
  const dict: Record<string, PlistValue | undefined> = {
    Label: spec.label,
    ProgramArguments: spec.programArguments,
    WorkingDirectory: spec.workingDirectory,
    RunAtLoad: spec.runAtLoad ?? false,
    KeepAlive: spec.keepAlive ?? false,
    ProcessType: spec.processType ?? "Interactive",
    LimitLoadToSessionType: spec.limitLoadToSessionType ?? "Aqua",
    StandardOutPath: spec.standardOutPath,
    StandardErrorPath: spec.standardErrorPath,
  };

  if (spec.environmentVariables && Object.keys(spec.environmentVariables).length > 0) {
    dict.EnvironmentVariables = spec.environmentVariables;
  }

  return serializePlist(dict);
}
