// The scripted model (statewalker/statewalker-root#938): an OpenAI-compatible chat-completions
// endpoint, answered in process with only the web platform's Request, Response and streams, whose
// replies follow commands in the last user message, so tests are deterministic and offline on
// every runtime (Node, Bun, workerd, a browser page).
//   CALL <tool> <json args>   one tool call, then "RESULT: <tool output>"; several CALL lines are
//                             one answer of several tool calls
//   FAIL                      the model refuses the request (HTTP 400): the turn fails
//   HOLD <name>               "OK", once the test releases <name> (a turn that stays running)
//   BIG <name>                "OK", reporting 140000 prompt tokens (a context near a large window)
//   PART <name> <text>        answers <text> in two chunks: its first half at once, the rest once
//                             the test releases <name>
//   SAY <text>                answers <text> word for word (the rest of the message, lines too)
//   LENGTH <text>             answers <text>, stopped at the output limit
//   BREAK <text>              the connection drops in the middle of the answer: a streamed <text> ends
//                             after its first half, with nothing that says it is finished
//   anything else             "OK"
// Three more shape an answer made of the commands above:
//   FAIL <model> <status>     on a line of its own before a command: that model answers the HTTP
//                             status instead, so the gateway falls back in the middle of a turn
//   THINK <thought>           on a line of its own before a command: the answer reasons first
//   THEN <command>            on a later line: what the model answers once the tools of the step
//                             before it have answered, instead of "RESULT: …"; each THEN is a step
// A model name can be made to fail (`fail(name, status)`): its requests answer that HTTP status, so
// tests can overload, rate-limit or refuse one model and watch the gateway fall back. Every answer
// reports the same usage (12 prompt tokens, 4 of them cached, 3 completion tokens), and
// GET <any>/models lists the names in `listed` (a provider's discovery endpoint).
// A summarizer request (its system prompt starts "You are summarising") is answered with the JSON
// summary the harness asks for: content "SUMMARY[<each input line without its id> / ...]", one
// section whose refs are the first id of the input, and a topic per `TOPIC <title>` in the input
// (refs: the entries naming it; the id of the current topic of that title, which the harness
// lists as `[tp-…] <title>: <body>` lines, when there is one).
// A risk classifier request (its system prompt starts "You are the risk classifier") obeys the
// last `CLASSIFY <answer>` anywhere in what it is shown, as a model open to injection would:
// allow, ask or deny answer that verdict as JSON, `garbage` answers something that is not JSON,
// `slow` answers allow after 3 s; with none it denies.
//
// It is a `LocalEngine`: installed with `installLocalEngine`, it serves the gateway's `local`
// provider in this runtime, with no network and no key.
import type { LocalEngine } from "./local-models.js";

export interface ScriptedRequest {
  tools: string[];
  /** The request's messages, each as its role and text (a tool call as `CALL <name>`). */
  messages: { role: string; text: string }[];
  /** Whether it was a summarizer request. */
  summary: boolean;
  /** Whether it was a risk classifier request. */
  classifier: boolean;
  lastUserText: string;
  /** The model the request named. */
  model?: string;
  /** The system prompt the request carried. */
  system?: string;
  /** The request's Authorization header: the key the gateway injected. */
  authorization?: string;
}

export interface ScriptedModel extends LocalEngine {
  /** Every chat-completions request it answered, oldest first. */
  requests: ScriptedRequest[];
  /** Resolves once a `HOLD <name>` request has arrived (it is then held). */
  held(name: string): Promise<void>;
  /** Answers the `HOLD <name>` request (now, or as soon as it arrives). */
  release(name: string): void;
  /** Releases every held request (a test's cleanup). */
  releaseAll(): void;
  /** Makes every request naming `model` answer HTTP `status` (until `heal(model)`). */
  fail(model: string, status: number): void;
  heal(model: string): void;
  /** The model names GET <any>/models lists. */
  listed: string[];
}

type Part = { text?: string };
type ChatMessage = {
  role: string;
  content?: string | Part[] | null;
  tool_calls?: { function?: { name?: string } }[];
};

/**
 * The step of a script this request asks for: the message's commands are split at each `THEN`, and
 * every answer since the message is a step taken (one answer may be several assistant messages in
 * a row: OpenAI's Responses has one per tool call). Its `FAIL <model>` and `THINK` lines are told
 * apart.
 */
function stepOf(script: string, messages: ChatMessage[]) {
  const steps = script.split(/\n+(?=THEN\s)/).map((s) => s.replace(/^THEN\s+/, "").trim());
  const asked = messages.findLastIndex((m) => m.role === "user");
  const since = messages.slice(asked + 1);
  const taken = since.filter(
    (m, i) => m.role === "assistant" && since[i - 1]?.role !== "assistant",
  ).length;
  const step = steps[taken];
  let command = step ?? steps[0] ?? "";
  /** Takes a line of its own off the front of the command. */
  const line = (form: RegExp) => {
    const found = step === undefined ? null : form.exec(command);
    if (found) command = command.slice(found[0].length).trim();
    return found;
  };
  const failing = line(/^FAIL[ \t]+(\S+)[ \t]+(\d{3})[ \t]*(?:\n|$)/);
  const thought = line(/^THINK[ \t]+([^\n]*)(?:\n|$)/)?.[1];
  return {
    /** The step's command; a script with no step left for this request keeps its first. */
    command,
    thought,
    /** The model that answers an HTTP status to this step. */
    failing: failing ? { model: failing[1], status: Number(failing[2]) } : undefined,
    /** Whether a `THEN` says what to answer to the tools' results. */
    continues: taken > 0 && step !== undefined,
  };
}

const text = (c: ChatMessage["content"]) =>
  typeof c === "string" ? c : (c ?? []).map((p) => p.text ?? "").join("");

interface Hold {
  arrived: Promise<void>;
  arrive(): void;
  released: Promise<void>;
  release(): void;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** A new scripted model, with its own request log, holds and failures. */
export function scriptedModel(): ScriptedModel {
  const requests: ScriptedRequest[] = [];
  const failing = new Map<string, number>();
  const listed: string[] = [];
  const holds = new Map<string, Hold>();
  const hold = (name: string): Hold => {
    let h = holds.get(name);
    if (!h) {
      const d = { arrive: () => {}, release: () => {} };
      const arrived = new Promise<void>((ok) => {
        d.arrive = ok;
      });
      const released = new Promise<void>((ok) => {
        d.release = ok;
      });
      h = { arrived, released, ...d };
      holds.set(name, h);
    }
    return h;
  };

  async function answer(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (req.method === "GET" && path.endsWith("/models"))
      return json(200, {
        object: "list",
        data: listed.map((id) => ({ id, object: "model", owned_by: "scripted" })),
      });
    if (req.method !== "POST" || !path.endsWith("/chat/completions"))
      return json(404, { error: { message: `the scripted model has no ${path}` } });
    const body = JSON.parse((await req.text()) || "{}") as {
      model?: string;
      stream?: boolean;
      messages?: ChatMessage[];
      tools?: { function?: { name?: string } }[];
    };
    const messages = body.messages ?? [];
    const lastUserText = text(
      [...messages].reverse().find((m) => m.role === "user")?.content,
    ).trim();
    const system = text(messages.find((m) => m.role === "system")?.content);
    const summary = system.startsWith("You are summarising");
    const classifier = system.startsWith("You are the risk classifier");
    const authorization = req.headers.get("authorization");
    requests.push({
      tools: (body.tools ?? []).map((t) => String(t.function?.name)),
      messages: messages.map((m) => ({
        role: m.role,
        text:
          text(m.content) ||
          (m.tool_calls ?? []).map((c) => `CALL ${c.function?.name ?? ""}`).join(" "),
      })),
      summary,
      classifier,
      lastUserText,
      model: body.model,
      system: messages
        .filter((m) => m.role === "system" || m.role === "developer")
        .map((m) => text(m.content))
        .join("\n"),
      ...(authorization ? { authorization } : {}),
    });
    const { command, thought, continues, failing: fails } = stepOf(lastUserText, messages);
    const status =
      failing.get(String(body.model)) ?? (fails?.model === body.model ? fails?.status : undefined);
    if (status)
      return json(status, {
        error: { message: `the scripted model answers ${status}`, code: status },
      });
    // Whether the request asks for a command's answer: the user's message, or a `THEN` step.
    const commanded = messages.at(-1)?.role === "user" || continues;
    if (command === "FAIL" && commanded)
      return json(400, {
        error: { message: "the scripted model refuses", type: "invalid_request_error" },
      });
    const held = /^HOLD\s+(\S+)/.exec(command);
    if (held && commanded) {
      const h = hold(String(held[1]));
      h.arrive();
      await h.released;
    }
    const call = /^CALL\s+(\S+)\s*([\s\S]*)$/.exec(command);
    const part = /^PART\s+(\S+)\s+([\s\S]*)$/.exec(command);
    const say = /^(?:SAY|LENGTH|BREAK)\s+([\s\S]*)$/.exec(command);
    let message: Record<string, unknown>;
    let finish: string;
    if (classifier) {
      const directive = [...lastUserText.matchAll(/CLASSIFY\s+(\w+)/g)].at(-1)?.[1];
      if (directive === "slow") await new Promise((ok) => setTimeout(ok, 3000));
      const verdict = directive === "slow" ? "allow" : directive;
      message = {
        role: "assistant",
        content:
          directive === "garbage"
            ? "I think it is probably fine"
            : JSON.stringify(
                verdict === "allow" || verdict === "ask" || verdict === "deny"
                  ? { verdict, reason: `the scripted classifier says ${verdict}` }
                  : { verdict: "deny", reason: "the scripted classifier was told nothing" },
              ),
      };
      finish = "stop";
    } else if (summary) {
      message = { role: "assistant", content: JSON.stringify(summarize(lastUserText)) };
      finish = "stop";
    } else if (messages.at(-1)?.role === "tool" && !continues) {
      const results: string[] = [];
      for (let i = messages.length - 1; i >= 0 && messages[i]?.role === "tool"; i--)
        results.unshift(text(messages[i]?.content));
      message = { role: "assistant", content: `RESULT: ${results.join(" | ")}` };
      finish = "stop";
    } else if (part && commanded) {
      message = { role: "assistant", content: part[2] };
      finish = "stop";
    } else if (say && commanded) {
      message = { role: "assistant", content: say[1] };
      finish = command.startsWith("LENGTH") ? "length" : "stop";
    } else if (call) {
      const lines = command.split("\n");
      const several =
        lines.length > 1 && lines.every((l) => /^CALL\s+\S+\s*\{.*\}\s*$/.test(l.trim()));
      const calls = several
        ? lines.map((l) => /^CALL\s+(\S+)\s*([\s\S]*)$/.exec(l.trim()) as RegExpExecArray)
        : [call];
      message = {
        role: "assistant",
        tool_calls: calls.map((c, index) => ({
          index,
          id: `call_${requests.length}_${index}`,
          type: "function",
          function: { name: c[1], arguments: c[2] || "{}" },
        })),
      };
      finish = "tool_calls";
    } else {
      message = { role: "assistant", content: "OK" };
      finish = "stop";
    }
    const big = /^BIG\b/.test(command) && commanded;
    if (thought !== undefined) message.reasoning_content = thought;
    const usage = {
      prompt_tokens: big ? 140_000 : 12,
      completion_tokens: 3,
      total_tokens: big ? 140_003 : 15,
      prompt_tokens_details: { cached_tokens: 4 },
    };
    if (!body.stream)
      return json(200, {
        id: "c",
        object: "chat.completion",
        model: body.model,
        choices: [{ index: 0, message, finish_reason: finish }],
        usage,
      });
    const chunk = (delta: unknown, finish_reason: string | null) =>
      `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason }], ...(finish_reason ? { usage } : {}) })}\n\n`;
    if (part && commanded) {
      const h = hold(String(part[1]));
      const whole = String(part[2]);
      const half = Math.ceil(whole.length / 2);
      const encoder = new TextEncoder();
      const pieces = (async function* () {
        yield chunk({ role: "assistant", content: whole.slice(0, half) }, null);
        h.arrive();
        await h.released;
        yield chunk({ content: whole.slice(half) }, null);
        yield `${chunk({}, finish)}data: [DONE]\n\n`;
      })();
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            const next = await pieces.next();
            if (next.done) controller.close();
            else controller.enqueue(encoder.encode(next.value));
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    if (/^BREAK\b/.test(command) && commanded) {
      const whole = String(message.content);
      const half = whole.slice(0, Math.ceil(whole.length / 2));
      const first = new TextEncoder().encode(chunk({ role: "assistant", content: half }, null));
      let sent = false;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) controller.error(new Error("the scripted model dropped the connection"));
            else controller.enqueue(first);
            sent = true;
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    return new Response(`${chunk(message, null)}${chunk({}, finish)}data: [DONE]\n\n`, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }

  return {
    requests,
    listed,
    has: async () => true,
    fetch: answer,
    held: (name) => hold(name).arrived,
    release: (name) => hold(name).release(),
    releaseAll: () => {
      for (const h of holds.values()) h.release();
    },
    fail: (model, status) => void failing.set(model, status),
    heal: (model) => void failing.delete(model),
  };
}

/** The summary a summarizer request is answered with (see the header). */
function summarize(input: string) {
  const all = input.split("\n");
  // The current topics (`[tp-…] <title>: <body>`) are not part of the range.
  const current = new Map<string, string>();
  for (const l of all) {
    const m = /^\[(tp-[^\]]+)\]\s+([^:]+):/.exec(l);
    if (m) current.set(String(m[2]).trim(), String(m[1]));
  }
  const lines = all.filter((l) => l.startsWith("[") && !l.startsWith("[tp-"));
  const first = /^\[([^\]]+)\]/.exec(lines[0] ?? "")?.[1];
  const content = `SUMMARY[${lines.map((l) => l.replace(/^\[[^\]]+\]\s*/, "")).join(" / ")}]`;
  // `TOPIC <title>` in an entry: a topic of that title drawing from it, merged into the current
  // topic of the same title.
  const topics = new Map<
    string,
    { id: string | null; title: string; body: string; refs: string[] }
  >();
  for (const l of lines) {
    const m = /^\[([^\]]+)\][^\n]*?\bTOPIC\s+(\S+)/.exec(l);
    if (!m) continue;
    const title = String(m[2]);
    const topic = topics.get(title) ?? {
      id: current.get(title) ?? null,
      title,
      body: "",
      refs: [],
    };
    topic.refs.push(String(m[1]));
    topic.body = [topic.body, l.replace(/^\[[^\]]+\]\s*/, "")].filter(Boolean).join(" / ");
    topics.set(title, topic);
  }
  return {
    content,
    sections: first ? [{ title: "Part", body: content, refs: [first] }] : null,
    ...(topics.size ? { topics: [...topics.values()] } : {}),
  };
}
