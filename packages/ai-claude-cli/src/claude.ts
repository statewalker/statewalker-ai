// One request to the Claude CLI: `claude -p`, held to answering. It gets no tool of its own, none of
// its user's settings, memory or MCP servers, and an empty folder to work in; the prompt goes in as
// text, so it reads no file and runs no command (tests/real.test.ts).
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequestError } from "./error.js";

/** What the CLI is asked. */
export interface Prompt {
  system: string;
  text: string;
  /** The JSON Schema the answer is held to; without one the answer is text. */
  schema?: object;
}

/** What the CLI answered: the fields used of its `result` message. */
export interface Answer {
  text: string;
  /** The value held to the schema. */
  value?: unknown;
  stopReason?: string;
  usage: { input: number; cached: number; output: number };
}

export interface AskOptions {
  /** Called when its turn comes, before the CLI starts; what it throws refuses the request. */
  onStart?(): void;
  /**
   * Hears the CLI's estimate of the cost in dollars, a failed run's too, before the next starts;
   * nothing for a run cut off (its client left, or its time was up), which never told its cost.
   */
  onCost?(dollars: number | undefined): void;
  /** Hears the text as it is written. */
  onText?(delta: string): void;
  /** Ends the CLI. */
  signal?: AbortSignal;
}

export type Ask = (model: string, prompt: Prompt, options?: AskOptions) => Promise<Answer>;

interface ResultMessage {
  subtype?: string;
  is_error?: boolean;
  api_error_status?: number | null;
  result?: string;
  structured_output?: unknown;
  stop_reason?: string | null;
  total_cost_usd?: number;
  usage?: {
    input_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    output_tokens?: number;
  };
}

const failure = (message: string, status = 500) =>
  new RequestError(message, status, status === 401 ? "authentication_error" : "server_error");

const TIMEOUT_MS = 10 * 60_000;

/**
 * Asks through `command` (the program and its first arguments). Runs at most `atOnce` CLIs, the
 * others wait. Its temporary folder holds one file per CLI at once, the system prompt, overwritten
 * by the next.
 */
export async function claudeCli(command: string[], atOnce: number): Promise<Ask> {
  const folder = await mkdtemp(join(tmpdir(), "ai-claude-cli-"));
  const free = Array.from({ length: atOnce }, (_, i) => i);
  const waiting: ((slot: number) => void)[] = [];
  return async (model, prompt, options = {}) => {
    const slot = free.pop() ?? (await new Promise<number>((r) => waiting.push(r)));
    try {
      options.signal?.throwIfAborted();
      options.onStart?.();
      return await run(command, folder, slot, model, prompt, options);
    } finally {
      const next = waiting.shift();
      if (next) next(slot);
      else free.push(slot);
    }
  };
}

async function run(
  [program = "claude", ...first]: string[],
  folder: string,
  slot: number,
  model: string,
  prompt: Prompt,
  { onText, onCost, signal }: AskOptions,
): Promise<Answer> {
  const systemFile = join(folder, `system-${slot}.txt`);
  await writeFile(systemFile, prompt.system, { mode: 0o600 });
  const args = [
    ...first,
    ...["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"],
    ...["--model", model, "--system-prompt-file", systemFile, "--no-session-persistence"],
    ...["--tools", "", "--restricted", "--strict-mcp-config", "--setting-sources", ""],
    ...(prompt.schema ? ["--json-schema", JSON.stringify(prompt.schema)] : []),
  ];
  const child = spawn(program, args, {
    cwd: folder,
    // Without this the CLI replaces an "@/path" anywhere in a prompt by that file's content.
    env: { ...process.env, CLAUDE_CODE_DISABLE_ATTACHMENTS: "1" },
    stdio: ["pipe", "pipe", "pipe"],
    timeout: TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  });
  let result: ResultMessage | undefined;
  let other = "";
  const read = (line: string) => {
    if (!line.trim()) return;
    let message: ResultMessage & {
      type?: string;
      event?: { type?: string; delta?: { type?: string; text?: string } };
    };
    try {
      message = JSON.parse(line);
    } catch {
      other += `${line}\n`;
      return;
    }
    if (message.type === "result") result = message;
    const delta = message.type === "stream_event" ? message.event?.delta : undefined;
    if (!prompt.schema && delta?.type === "text_delta" && delta.text) onText?.(delta.text);
  };
  let rest = "";
  child.stdout.setEncoding("utf8").on("data", (data: string) => {
    const lines = (rest + data).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) read(line);
  });
  child.stderr.setEncoding("utf8").on("data", (data: string) => {
    other += data;
  });
  child.stdin.on("error", () => {}); // It ended without reading: what it printed says why.
  // A prompt that starts with "/" would be a command to the CLI.
  child.stdin.end(/^\s*\//.test(prompt.text) ? `The message:\n\n${prompt.text}` : prompt.text);
  await new Promise<void>((done, failed) => {
    child.on("error", (e) => {
      if (signal?.aborted) {
        onCost?.(undefined);
        failed(e);
      } else failed(failure(`${program} did not start: ${e.message}`));
    });
    child.on("close", () => done());
  });
  read(rest);

  if (!result && child.killed) {
    onCost?.(undefined);
    throw failure(`${program} was still writing after ${TIMEOUT_MS / 60_000} minutes`);
  }
  if (!result) throw failure(`${program} gave no answer: ${other.trim().slice(0, 500)}`);
  onCost?.(result.total_cost_usd ?? 0);
  if (result.is_error || (result.subtype && result.subtype !== "success"))
    throw failure(
      result.result || `the CLI ended with ${result.subtype}`,
      result.api_error_status ?? 500,
    );
  if (prompt.schema && result.structured_output === undefined)
    throw failure(`no answer in the form asked for: ${result.result ?? ""}`);
  const { usage = {} } = result;
  return {
    text: result.result ?? "",
    ...(prompt.schema ? { value: result.structured_output } : {}),
    ...(result.stop_reason ? { stopReason: result.stop_reason } : {}),
    usage: {
      input: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
      cached: usage.cache_read_input_tokens ?? 0,
      output: usage.output_tokens ?? 0,
    },
  };
}
