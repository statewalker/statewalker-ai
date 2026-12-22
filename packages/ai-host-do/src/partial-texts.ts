// The text of an answer on its way from the model gateway (in the Workspace DO) to the agent session
// it is for: in parts, one call at a time, at most one per PART_MS. What comes while a call is on
// its way joins the next one. An answer shorter than PART_MS sends none: it comes whole.
import type { OnModelText } from "@statewalker/ai-environment";

const PART_MS = 50;

export interface TextPart {
  /** The answer's id, which its message item takes: a fallback's answer has another. */
  id: string;
  from: number;
  text: string;
}

export function partialTexts(send: (part: TextPart) => unknown): {
  onText: OnModelText;
  /** Sends nothing more; resolves once the part on its way has arrived. */
  end(): Promise<void>;
} {
  let answer: { attempt: number; id: string; text: string; sent: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sending: Promise<void> | undefined;
  let ended = false;
  const schedule = () => {
    if (ended || timer !== undefined || sending || !answer || answer.sent >= answer.text.length)
      return;
    timer = setTimeout(() => {
      timer = undefined;
      const now = answer;
      if (ended || !now) return;
      const part = { id: now.id, from: now.sent, text: now.text.slice(now.sent) };
      now.sent = now.text.length;
      sending = (async () => {
        try {
          await send(part);
        } catch {
          // Only watching is lost: the answer itself is the response's.
          ended = true;
        }
        sending = undefined;
        schedule();
      })();
    }, PART_MS);
  };
  return {
    onText(text, attempt) {
      if (answer?.attempt !== attempt)
        answer = { attempt, id: `it-${crypto.randomUUID()}`, text: "", sent: 0 };
      answer.text = text;
      schedule();
    },
    async end() {
      ended = true;
      clearTimeout(timer);
      await sending;
    },
  };
}
