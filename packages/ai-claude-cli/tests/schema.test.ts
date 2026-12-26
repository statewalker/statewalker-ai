// What a request asks of the CLI: the schema its calls are held to.
import { expect, it } from "vitest";
import { type ChatRequest, promptOf } from "../src/chat.js";

const messages = [{ role: "user", content: "x" }];
const f = (name: string, parameters?: object) => ({
  function: { name, ...(parameters ? { parameters } : {}) },
});
// biome-ignore lint/suspicious/noExplicitAny: a schema's parts
const callsOf = (request: Partial<ChatRequest>): any =>
  (promptOf({ messages, ...request }).schema as { properties?: { calls?: unknown } })?.properties
    ?.calls;

it("holds calls to the tools named, as many as asked for", () => {
  const tools = [f("a"), f("b")];
  const names = (request: Partial<ChatRequest>) =>
    callsOf(request).items.anyOf.map(
      (t: { properties: { name: { const: string } } }) => t.properties.name.const,
    );
  expect(names({ tools })).toEqual(["a", "b"]);
  expect(callsOf({ tools }).minItems).toBeUndefined();
  expect(callsOf({ tools, tool_choice: "required" }).minItems).toBe(1);
  expect(callsOf({ tools, parallel_tool_calls: false }).maxItems).toBe(1);
  const one = { tools, tool_choice: { type: "function", function: { name: "b" } } };
  expect(names(one)).toEqual(["b"]);
  expect(callsOf(one).minItems).toBe(1);
  expect(promptOf({ messages, tools, tool_choice: "none" }).schema).toBeUndefined();
  expect(() => promptOf({ messages, tools, tool_choice: { function: { name: "c" } } })).toThrow(
    /names no tool/,
  );
});

it("keeps a tool schema's references to itself", () => {
  const parameters = {
    type: "object",
    properties: { root: { $ref: "#/$defs/node" }, all: { $ref: "#" } },
    $defs: { node: { type: "string" } },
  };
  const at = "#/properties/calls/items/anyOf/1/properties/arguments";
  const { properties } = callsOf({ tools: [f("a"), f("b", parameters)] }).items.anyOf[1].properties
    .arguments;
  expect(properties).toEqual({ root: { $ref: `${at}/$defs/node` }, all: { $ref: at } });
});

it("leaves out names and dialects, which the CLI refuses, but not a property called so", () => {
  const schema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "x",
    type: "object",
    properties: { $id: { type: "string" }, next: { $ref: "#" } },
  };
  const { $schema, $id, ...rest } = schema;
  const format = { type: "json_schema", json_schema: { schema } };
  expect(promptOf({ messages, response_format: format }).schema).toEqual(rest);
  const [a] = callsOf({ tools: [f("a", schema), f("b", schema)] }).items.anyOf;
  expect(a.properties.arguments).not.toHaveProperty("$id");
  expect(a.properties.arguments).not.toHaveProperty("$schema");
  expect(a.properties.arguments.properties.$id).toEqual({ type: "string" });
});

it("refuses tools together with a JSON answer, and a request with nothing said", () => {
  expect(() =>
    promptOf({ messages, tools: [f("a")], response_format: { type: "json_object" } }),
  ).toThrow(/not supported together/);
  expect(() => promptOf({ messages: [{ role: "system", content: "x" }] })).toThrow(/messages/);
});
