import { createHash } from "node:crypto";
import { resolve } from "node:path";

import { compactRecoverably } from "./compact/text.ts";
import { MetricsRecorder } from "./metrics.ts";
import { ContextStore } from "./store.ts";
import { byteLength, countTextTokens } from "./tokenizer.ts";
import type { TokenSkeinConfig, JsonObject } from "./types.ts";

const UNSAFE_COMMAND = /(?:^|\s)(?:rm|mv|cp|chmod|chown|sudo|dd|mkfs|kill|pkill|git\s+(?:push|reset|clean|checkout|switch|commit|merge|rebase)|docker\s+(?:rm|rmi|stop|kill)|kubectl\s+(?:delete|apply)|terraform\s+apply)(?:\s|$)/i;
const SHELL_CONTROL = /[\x00-\x08\x0a-\x1f\x7f;&|><`$(){}]/;
const SAFE_COMMAND = /^\s*(?:git\s+(?:status|diff|log|show|rev-parse)\b|rg\b|grep\b|find\b|ls\b|tree\b|wc\b|cat\b|head\b|tail\b)/i;
const SAFE_BINARIES = new Set(["rg", "grep", "find", "ls", "tree", "wc", "cat", "head", "tail"]);
const SAFE_GIT_SUBCOMMANDS = new Set(["status", "diff", "log", "show", "rev-parse"]);
const UNSAFE_OPTION_TOKEN = /^(?:--pre(?:=|$)|--pre-glob(?:=|$)|--ext-diff(?:=|$)|--textconv(?:=|$)|--output(?:-directory)?(?:=|$)|--?(?:exec|execdir|ok|okdir|delete|fls|fprint0?|fprintf)(?:=|$))/i;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function ownInvocation(): string {
  if (process.env.TOKEN_SKEIN_BIN) return shellQuote(process.env.TOKEN_SKEIN_BIN);
  const script = resolve(process.argv[1] ?? "src/cli.ts");
  return `${shellQuote(process.execPath)} ${shellQuote(script)}`;
}

export function shellSpawnArgs(command: string): string[] {
  return ["/usr/bin/env", "zsh", "-f", "-c", command];
}

export function parseSafeShellTokens(command: string): string[] | null {
  if (!command || SHELL_CONTROL.test(command)) return null;
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\") {
        const next = command[index + 1];
        if (next === undefined) return null;
        if (next === '"' || next === "\\") {
          current += next;
          index += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\") {
      const next = command[index + 1];
      if (next === undefined) return null;
      current += next;
      inToken = true;
      index += 1;
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (quote !== null) return null;
  if (inToken) tokens.push(current);
  return tokens;
}

function tokenHasUnsafeOption(binary: string, token: string): boolean {
  if (UNSAFE_OPTION_TOKEN.test(token)) return true;
  if (/^-o/.test(token)) return true;
  if (binary === "tree" && /^-[a-zA-Z]*o/.test(token)) return true;
  return false;
}

function validateSafeCommand(command: string, allowRtk: boolean): boolean {
  if (!command || SHELL_CONTROL.test(command)) return false;
  if (UNSAFE_COMMAND.test(command)) return false;
  if (/token-skein|src\/cli\.ts\s+shell/.test(command)) return false;

  const trimmed = command.trimStart();
  const rawUnderlying = allowRtk && trimmed.startsWith("rtk ") ? trimmed.slice(4) : trimmed;
  if (!SAFE_COMMAND.test(rawUnderlying)) return false;

  const tokens = parseSafeShellTokens(command);
  if (!tokens || tokens.length === 0) return false;
  if (tokens.some((token) => /token-skein/i.test(token))) return false;

  const underlying = allowRtk && tokens[0] === "rtk" ? tokens.slice(1) : tokens;
  const binary = underlying[0]?.toLowerCase();
  if (!binary) return false;

  let args: string[];
  if (binary === "git") {
    const subcommand = underlying[1]?.toLowerCase();
    if (!subcommand || !SAFE_GIT_SUBCOMMANDS.has(subcommand)) return false;
    args = underlying.slice(2);
  } else if (SAFE_BINARIES.has(binary)) {
    args = underlying.slice(1);
  } else {
    return false;
  }

  for (const arg of args) {
    if (tokenHasUnsafeOption(binary, arg)) return false;
  }
  return true;
}

export function commandIsSafeToRewrite(command: string): boolean {
  return validateSafeCommand(command, false);
}

export function commandIsSafeToRun(command: string): boolean {
  return validateSafeCommand(command, true);
}

export function rewriteWithRtk(command: string): string | null {
  const result = Bun.spawnSync(["rtk", "rewrite", command], {
    stdout: "pipe",
    stderr: "ignore",
    env: process.env,
  });
  if (result.exitCode !== 0) return null;
  const rewritten = result.stdout.toString("utf8").trim();
  return rewritten.startsWith("rtk ") && commandIsSafeToRun(rewritten) ? rewritten : null;
}

export interface CodexHookInput {
  tool_name?: string;
  tool_input?: Record<string, unknown>;
}

export function buildCodexHookResponse(
  input: CodexHookInput,
  config: TokenSkeinConfig,
): JsonObject | null {
  if (!config.shell.enabled || input.tool_name !== "Bash" || !input.tool_input) return null;
  const rawCommand = input.tool_input.command ?? input.tool_input.cmd;
  if (typeof rawCommand !== "string" || !commandIsSafeToRewrite(rawCommand)) return null;
  const rewritten = config.shell.preferRtk ? rewriteWithRtk(rawCommand) ?? rawCommand : rawCommand;
  const encoded = Buffer.from(rewritten, "utf8").toString("base64url");
  const command = `${ownInvocation()} shell --encoded ${encoded}`;
  const autoAllow = config.shell.autoAllow === true;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: autoAllow ? "allow" : "ask",
      permissionDecisionReason: "TokenSkein safe output-filter rewrite",
      updatedInput: { ...input.tool_input, command },
    },
  };
}

export async function runFilteredShell(encoded: string, config: TokenSkeinConfig): Promise<number> {
  let command: string;
  try {
    command = Buffer.from(encoded, "base64url").toString("utf8");
  } catch {
    throw new Error("Invalid encoded shell command.");
  }
  if (!commandIsSafeToRun(command)) {
    throw new Error("Refusing to run a shell command that failed output-filter safety revalidation.");
  }
  const child = Bun.spawn(shellSpawnArgs(command), {
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const combined = [stdout ? `[stdout]\n${stdout}` : "", stderr ? `[stderr]\n${stderr}` : ""]
    .filter(Boolean)
    .join("\n");
  if (byteLength(combined) < config.shell.minimumBytes) {
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
    return exitCode;
  }

  const store = new ContextStore(config.storeDirectory, config.archive.maxBytes);
  const metrics = new MetricsRecorder(config.eventsPath);
  const compacted = await compactRecoverably(combined, store, {
    kind: "shell_output",
    maximumLines: exitCode === 0 ? config.shell.maximumLines : config.shell.maximumLines * 2,
    ttlSeconds: config.compression.ttlSeconds,
    metadata: {
      commandHash: createHash("sha256").update(command).digest("hex").slice(0, 16),
      exitCode,
      rtk: command.trimStart().startsWith("rtk "),
    },
  });
  const before = countTextTokens(combined);
  const after = countTextTokens(compacted.text);
  await metrics.record({
    timestamp: new Date().toISOString(),
    kind: "shell",
    source: "shell",
    originalBytes: compacted.originalBytes,
    optimizedBytes: compacted.compactedBytes,
    estimatedTokensBefore: before,
    estimatedTokensAfter: after,
    ...(compacted.reference ? { reference: compacted.reference } : {}),
    metadata: { exitCode, rtk: command.trimStart().startsWith("rtk ") },
  });
  process.stdout.write(`${compacted.text}\n`);
  return exitCode;
}
