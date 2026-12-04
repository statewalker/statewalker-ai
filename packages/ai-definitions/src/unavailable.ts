// What a plugin has that the harness can't convert or run (statewalker/statewalker-root#102): a
// Gemini CLI discovery-command tool, an OpenCode plugin registered in code, a pi extension the
// isolate refuses, a command, prompt or context file the catalog has no slot for. Each is listed,
// never dropped silently: in the load's `problems`, and in the plugin's
// `dev.cellb.harness/unavailable.json`, where a session can show it.

/** The list's path in a plugin in the standard layout. */
export const UNAVAILABLE = "dev.cellb.harness/unavailable.json";

/** One component the harness can't convert or run. */
export interface Unavailable {
  /** What it is: `tool`, `extension`, `plugin`, `agent`, `command`, `prompt`, `context`, … */
  kind: string;
  /** Its name in its own layout (a tool's name, a command's `a:b`, a file's path). */
  name: string;
  /** Why it is unavailable. */
  reason: string;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** The problem line that reports it, for plugin `plugin`. */
export const unavailableProblem = (plugin: string, u: Unavailable) =>
  `${plugin}: ${u.kind} '${u.name}' is unavailable: ${u.reason}`;

/** The components a list file holds (none when absent or malformed). */
export function parseUnavailable(data: Uint8Array | string | undefined): Unavailable[] {
  if (data === undefined) return [];
  try {
    const doc = JSON.parse(typeof data === "string" ? data : dec.decode(data));
    const list = Array.isArray(doc?.components) ? doc.components : [];
    return list.filter(
      (u: unknown): u is Unavailable =>
        !!u &&
        typeof (u as Unavailable).kind === "string" &&
        typeof (u as Unavailable).name === "string" &&
        typeof (u as Unavailable).reason === "string",
    );
  } catch {
    return [];
  }
}

/** The list file's bytes, sorted by kind and name so the plugin's hash is stable. */
export function formatUnavailable(list: readonly Unavailable[]): Uint8Array {
  const components = [...list].sort((a, b) =>
    a.kind === b.kind ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : a.kind < b.kind ? -1 : 1,
  );
  return enc.encode(`${JSON.stringify({ components }, null, 2)}\n`);
}
