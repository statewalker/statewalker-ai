// In place of the Claude CLI: takes the arguments src/claude.ts gives it and prints what
// `claude -p --output-format stream-json` prints. The prompt says what:
//   VALUE <json>   answers that value, held to a schema     FAIL        a refused sign-in
//   SEEN           what it was started with                 HANG        writes a word, then waits
//   AGAIN          writes a word, then its whole answer
// and anything else is said back, a word at a time.
import { readFileSync } from "node:fs";
import { text } from "node:stream/consumers";

const option = (name) => {
  const at = process.argv.indexOf(name);
  return at < 0 ? undefined : process.argv[at + 1];
};
const print = (message) => console.log(JSON.stringify(message));
const say = (words) =>
  print({ type: "stream_event", event: { delta: { type: "text_delta", text: words } } });
const prompt = (await text(process.stdin)).trim();
const schema = option("--json-schema");
const result = {
  type: "result",
  subtype: "success",
  is_error: false,
  stop_reason: "end_turn",
  total_cost_usd: 0.5,
  usage: { input_tokens: 7, cache_read_input_tokens: 4, output_tokens: 3 },
};
print({ type: "system", subtype: "init" });
const value = /VALUE (\{.*\})/.exec(prompt)?.[1];
if (prompt.includes("HANG")) {
  say("wait");
  setTimeout(() => {}, 60_000);
} else if (prompt.includes("AGAIN")) {
  say("one ");
  say("one ");
  say("two");
  print({ ...result, result: "one two" });
} else if (prompt.includes("FAIL"))
  print({ ...result, is_error: true, api_error_status: 401, result: "Not signed in" });
else if (schema && value) print({ ...result, result: value, structured_output: JSON.parse(value) });
else if (schema) print({ ...result, subtype: "error_max_structured_output_retries" });
else {
  const seen = {
    system: readFileSync(option("--system-prompt-file"), "utf8"),
    model: option("--model"),
    tools: option("--tools"),
    attachments: process.env.CLAUDE_CODE_DISABLE_ATTACHMENTS,
  };
  const answer = prompt === "SEEN" ? JSON.stringify(seen) : prompt;
  for (const word of answer.split(/(?<= )/)) say(word);
  print({ ...result, result: answer });
}
