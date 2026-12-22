// The Responses events of a message read while the model writes it: its item brings the rest, and
// one that no item comes for (a fallback model answers instead, or the turn failed) is ended.
import { expect, it } from "vitest";
import { EventEncoder } from "../src/responses.js";

const message = (id: string, text: string) => ({
  type: "message",
  id,
  status: "completed",
  role: "assistant",
  content: [{ type: "output_text", text, annotations: [] }],
});
const short = (events: Record<string, unknown>[]) =>
  events.map((e) => [
    String(e.type).slice("response.".length),
    e.output_index,
    e.delta ?? e.text ?? (e.item as { status?: string } | undefined)?.status,
  ]);

it("sends the rest of a message its text was read of", () => {
  const encoder = new EventEncoder();
  const events = [
    ...encoder.textEvents({ id: "a", text: "one " }),
    ...encoder.textEvents({ id: "a", text: "two" }),
    ...encoder.itemEvents(message("a", "one two three")),
    ...encoder.endText(),
  ];
  expect(short(events)).toEqual([
    ["output_item.added", 0, "in_progress"],
    ["content_part.added", 0, undefined],
    ["output_text.delta", 0, "one "],
    ["output_text.delta", 0, "two"],
    ["output_text.delta", 0, " three"],
    ["output_text.done", 0, "one two three"],
    ["content_part.done", 0, undefined],
    ["output_item.done", 0, "completed"],
  ]);
  expect(events.map((e) => e.sequence_number)).toEqual(events.map((_, i) => i));
});

it("ends a message given up before the one that replaces it, and at the end", () => {
  const encoder = new EventEncoder();
  const events = [
    ...encoder.textEvents({ id: "a", text: "given up" }),
    ...encoder.itemEvents(message("b", "instead")),
    ...encoder.textEvents({ id: "c", text: "cut" }),
    ...encoder.endText(),
  ];
  expect(
    short(events).filter(([type]) => /item\.(added|done)|text\.done/.test(String(type))),
  ).toEqual([
    ["output_item.added", 0, "in_progress"],
    ["output_text.done", 0, "given up"],
    ["output_item.done", 0, "incomplete"],
    ["output_item.added", 1, "in_progress"],
    ["output_text.done", 1, "instead"],
    ["output_item.done", 1, "completed"],
    ["output_item.added", 2, "in_progress"],
    ["output_text.done", 2, "cut"],
    ["output_item.done", 2, "incomplete"],
  ]);
});
