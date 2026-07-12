import { Writable } from "node:stream";
import pc from "picocolors";
import { SANDBOX_APP_DIR, tail, type SandboxInstance } from "./sandbox.js";

export interface TurnResult {
  sessionId?: string;
  isError: boolean;
  costUsd?: number;
}

/**
 * Run one headless Claude Code turn inside the sandbox, streaming
 * assistant text and tool activity as it happens. Output goes to the
 * terminal by default; pass `log` to redirect (e.g. to a per-app file
 * when many agents run concurrently).
 */
export async function runAgentTurn(
  sandbox: SandboxInstance,
  opts: {
    prompt: string;
    sessionId?: string;
    model?: string;
    log?: (text: string) => void;
  },
): Promise<TurnResult> {
  const log = opts.log ?? ((text: string) => console.log(text));
  const args = [
    "-p", opts.prompt,
    "--output-format", "stream-json",
    "--verbose",
    "--dangerously-skip-permissions",
  ];
  if (opts.sessionId) args.push("--resume", opts.sessionId);
  if (opts.model) args.push("--model", opts.model);

  const result: TurnResult = { sessionId: opts.sessionId, isError: false };
  let stderrBuffer = "";

  const command = await sandbox.runCommand({
    cmd: "claude",
    args,
    cwd: SANDBOX_APP_DIR,
    stdout: lineParser((line) => handleEvent(line, result, log)),
    stderr: new Writable({
      write(chunk, _encoding, callback) {
        stderrBuffer += String(chunk);
        callback();
      },
    }),
  });

  if (command.exitCode !== 0) {
    result.isError = true;
    const detail = tail(stderrBuffer, 15);
    log(pc.red(`\nagent exited with code ${command.exitCode}${detail ? `:\n${detail}` : ""}`));
  }
  return result;
}

/** A Writable that splits chunks into lines and hands each to `onLine`. */
function lineParser(onLine: (line: string) => void): Writable {
  let buffer = "";
  return new Writable({
    write(chunk, _encoding, callback) {
      buffer += String(chunk);
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) onLine(line);
      }
      callback();
    },
    final(callback) {
      if (buffer.trim()) onLine(buffer);
      callback();
    },
  });
}

function handleEvent(line: string, result: TurnResult, log: (text: string) => void): void {
  let event: any;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }

  switch (event.type) {
    case "system":
      if (event.subtype === "init" && event.session_id) {
        result.sessionId = event.session_id;
      }
      break;
    case "assistant": {
      for (const block of event.message?.content ?? []) {
        if (block.type === "text" && block.text.trim()) {
          log(`\n${block.text.trim()}`);
        } else if (block.type === "tool_use") {
          log(pc.dim(`  ⚒ ${block.name}(${toolSummary(block.name, block.input)})`));
        }
      }
      break;
    }
    case "result":
      result.isError = Boolean(event.is_error);
      if (typeof event.total_cost_usd === "number") {
        result.costUsd = event.total_cost_usd;
      }
      if (event.session_id) result.sessionId = event.session_id;
      break;
  }
}

function toolSummary(name: string, input: Record<string, unknown> | undefined): string {
  if (!input) return "";
  const summary =
    (input.file_path as string) ??
    (input.command as string) ??
    (input.pattern as string) ??
    (input.url as string) ??
    (input.description as string) ??
    "";
  const text = String(summary).replace(/\s+/g, " ");
  return text.length > 90 ? `${text.slice(0, 90)}…` : text;
}
