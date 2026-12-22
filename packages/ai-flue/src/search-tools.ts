// The `grep` and `glob` tools, over the shell of the session's sandbox (the gated file view). Flue 2
// shipped them and Flue 3 does not; ported from its v2.3.0 (Apache-2.0), so agents keep the same tools.
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";

const MAX_MATCHES = 100;
const MAX_LINE = 500;
const MAX_PATHS = 1000;

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/** One command of the sandbox's shell: its exit code and output. */
async function shell(command: string, api: ToolExecutionApi, context: Context) {
  if (!api.env) throw new Error("ENOSYS: the session has no file view");
  let output = "";
  const result = await api.env.exec(
    command,
    {
      onOutput: (chunk) => {
        output += chunk;
      },
    },
    context,
  );
  if (!result.ok) throw result.error;
  return { exitCode: result.value.exitCode, output: output.trim() };
}

const string = (description: string) => ({ type: "string", description });

export const grepTool = {
  name: "grep",
  label: "Search Files",
  description:
    "Search file contents for a regex pattern. Returns matching lines with file paths and line numbers.",
  parameters: {
    type: "object",
    properties: {
      pattern: string("Search pattern (regex)"),
      path: string("Directory or file to search (default: .)"),
      include: string('Glob filter, e.g. "*.ts"'),
      literal: { type: "boolean", description: "Match the pattern as literal text" },
    },
    required: ["pattern"],
  },
  async execute(
    args: { pattern: string; path?: string; include?: string; literal?: boolean },
    api: ToolExecutionApi,
    context: Context,
  ) {
    const include = args.include ? ` --include=${quote(args.include)}` : "";
    const { exitCode, output } = await shell(
      `grep -rnH ${args.literal ? "-F" : "-E"}${include} -- ${quote(args.pattern)} ${quote(args.path || ".")}`,
      api,
      context,
    );
    if (exitCode > 1) throw new Error(`grep failed: ${output}`);
    if (!output) return text("No matches found.");
    const lines = output.split("\n");
    const shown = lines
      .slice(0, MAX_MATCHES)
      .map((line) => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}...` : line))
      .join("\n");
    return text(
      lines.length > MAX_MATCHES
        ? `${shown}\n\n[Showing ${MAX_MATCHES} of ${lines.length} matches. Narrow your search.]`
        : shown,
    );
  },
} as unknown as ToolRegistration;

export const globTool = {
  name: "glob",
  label: "Find Files",
  description:
    "Find files by filename pattern using shell find -name semantics. Returns matching file paths.",
  parameters: {
    type: "object",
    properties: {
      pattern: string('Filename pattern, e.g. "*.ts"'),
      path: string("Directory to search in (default: .)"),
    },
    required: ["pattern"],
  },
  async execute(args: { pattern: string; path?: string }, api: ToolExecutionApi, context: Context) {
    const { output } = await shell(
      `find ${quote(args.path || ".")} -type f -name ${quote(args.pattern)} 2>/dev/null | head -${MAX_PATHS}`,
      api,
      context,
    );
    return text(output || "No files found matching pattern.");
  },
} as unknown as ToolRegistration;
