// The text of an answer sent on in parts: batched, in order, one call at a time, and nothing after
// the end.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { partialTexts, type TextPart } from "../src/partial-texts.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("joins what comes while a part is on its way into the next one", async () => {
  const sent: TextPart[] = [];
  let arrive = () => {};
  const parts = partialTexts((part) => {
    sent.push(part);
    return new Promise<void>((ok) => {
      arrive = ok;
    });
  });
  parts.onText("a", 0);
  parts.onText("ab", 0);
  await vi.advanceTimersByTimeAsync(50);
  parts.onText("abc", 0);
  parts.onText("abcd", 0);
  await vi.advanceTimersByTimeAsync(500);
  expect(sent.map((p) => [p.from, p.text])).toEqual([[0, "ab"]]);
  arrive();
  await vi.advanceTimersByTimeAsync(50);
  expect(sent.map((p) => [p.from, p.text])).toEqual([
    [0, "ab"],
    [2, "cd"],
  ]);
  expect(new Set(sent.map((p) => p.id)).size).toBe(1);
});

it("starts a fallback's answer over, under another id", async () => {
  const sent: TextPart[] = [];
  const parts = partialTexts((part) => sent.push(part));
  parts.onText("first", 0);
  await vi.advanceTimersByTimeAsync(50);
  parts.onText("se", 1);
  await vi.advanceTimersByTimeAsync(50);
  expect(sent.map((p) => [p.from, p.text])).toEqual([
    [0, "first"],
    [0, "se"],
  ]);
  expect(sent[1]?.id).not.toBe(sent[0]?.id);
});

it("sends nothing for a short answer, nothing after the end, and survives a failed call", async () => {
  const send = vi.fn(async () => {
    throw new Error("gone");
  });
  const short = partialTexts(send);
  short.onText("OK", 0);
  await short.end();
  await vi.advanceTimersByTimeAsync(500);
  expect(send).not.toHaveBeenCalled();
  const failing = partialTexts(send);
  failing.onText("a", 0);
  await vi.advanceTimersByTimeAsync(50);
  failing.onText("ab", 0);
  await vi.advanceTimersByTimeAsync(500);
  await failing.end();
  expect(send).toHaveBeenCalledTimes(1);
});
