// The embedding host (statewalker/statewalker-root#936): another application's Worker that runs the
// harness inside its own deployment gives it, through this object, what a standalone deployment
// reads from its own Issuer, Worker vars and store:
// - who a caller is, from the host's own access tokens (the Issuer and DEV_LOGIN stay for
//   standalone deployments, and for a host that leaves `identify` out);
// - a workspace's files, its first-level folders the projects, already narrowed by the host's own
//   rules for agents (the harness's gate still applies its ignore rules and pre-images on top);
// - the members of a project and their roles;
// - the model configuration and the secrets (the provider keys) of a workspace, at deployment
//   level, each secret bound to its plugins and hosts as DEPLOYMENT_SECRETS' are.
// Every part is optional: what the host leaves out, the deployment's own configuration answers.
// The host installs it in its Worker's module scope, before any request, so every Durable Object
// of the same realm finds it (each method gets the Worker's `env`, to reach the host's own
// bindings). It is held on the realm's global object, so a Worker bundled with its own copy of
// this package finds it too.
import { parseRolesFile, type RoleSource, rolesFilePath } from "@statewalker/ai-access";
import {
  checkBinding,
  checkSecretName,
  type ResolvedSecret,
  type SecretInfo,
} from "@statewalker/ai-environment";
import type { FilesApi } from "@statewalker/webrun-files";

/** A caller the host vouches for: a user of one workspace, until `expires` (ms since the epoch). */
export interface HostCaller {
  user: string;
  workspace: string;
  expires?: number;
}

/** A secret of the host's, and where it may go (the plugins and hosts it is bound to). */
export interface HostSecret {
  value: string;
  plugins: string[];
  hosts: string[];
}

export interface EmbeddingHost {
  /**
   * The caller an access token names, by the host's own tokens. Throws (EAUTH) for a token that
   * names nobody. Called on every session API call, as the Issuer's tokens are checked.
   */
  identify?(token: string, env: unknown): Promise<HostCaller>;
  /**
   * The files of a workspace (its first-level folders are its projects), as agents and members may
   * see them under the host's rules: what the host hides is neither listed nor readable through it.
   *
   * With `session`, the files as one agent session reads and writes them
   * (statewalker/statewalker-root#1243): the host may give each its own (a draft of what it writes,
   * say). It is the session the user talks to, for its sub-agents too. Without, the workspace's own:
   * members' views, the harness's settings, roles and definitions.
   */
  files?(workspace: string, env: unknown, session?: string): Promise<FilesApi>;
  /**
   * The members of a project of a workspace and their roles (`owner`, `editor`, `viewer`, or the
   * project's own, defined in its roles file), `undefined` when the host does not know the project:
   * the deployment's role sources (ROLE_SOURCES) answer it then. The project `""` is the
   * workspace itself (its admins).
   */
  members?(
    workspace: string,
    project: string,
    env: unknown,
  ): Promise<Record<string, string[]> | undefined>;
  /**
   * The workspace's model configuration at deployment level (`{providers, models, allow?,
   * default?}`, as the MODELS var), in place of MODELS. `undefined`: MODELS answers.
   */
  models?(workspace: string, env: unknown): Promise<unknown>;
  /** The workspace's deployment-level secrets, by name, beside DEPLOYMENT_SECRETS'. */
  secrets?(workspace: string, env: unknown): Promise<Record<string, HostSecret>>;
  /**
   * The host's own tools for a session (statewalker/statewalker-root#937), offered to its model
   * beside the harness's and the plugins' (a name the session already has is left out). Asked at
   * every turn, so what the host offers may change between turns. Each runs in the session's
   * Durable Object, in the host's realm.
   */
  tools?(session: HostSession, env: unknown): Promise<EmbeddingHostTool[]>;
  /**
   * The host's own commands of the session's `bash` tool (statewalker/statewalker-root#1190):
   * their output pipes into the shell's other commands without a request of the model between.
   * Asked at every turn. A name the shell has already (`cat`, `node`, `curl`) is left out. The
   * model is not told of them: the host's `instructions` do. The host decides each run itself
   * (`gate` sees the `bash` call alone); a run cannot wait on an approval, so what the host would
   * ask about it refuses, saying so.
   */
  commands?(session: HostSession, env: unknown): Promise<EmbeddingHostCommand[]>;
  /**
   * The host's rule for one tool call, before the harness's own checks (its limits, its mode and
   * path rules for files): `allow` (or nothing) lets the harness decide; `deny` refuses the call
   * and its reason is what the model sees; `ask` ends the turn waiting on the user's approval,
   * and approving it runs the stored call once. Asked for every call the model makes, whoever's
   * tool it is. File and shell tools (`kind` "files") cannot wait on this approval: their `ask`
   * is refused with its reason (their changes wait on the harness's own approvals). An unattended
   * session's `ask` is refused too.
   */
  gate?(call: HostToolCall, env: unknown): Promise<HostGateAnswer | undefined>;
  /**
   * Run hooks: called once before the first tool call of each turn (none when a turn calls no
   * tool), before the gate. A hook that throws refuses that call with its message.
   */
  beforeTools?(turn: HostSession & { turn: string }, env: unknown): Promise<void>;
  /**
   * The host's instructions for a session (statewalker/statewalker-root#941): text the model gets
   * after the agent's own instructions, as the plugins the host has installed now ask. Asked at
   * every turn, so what the host adds may change between turns; nothing (or blank) adds nothing.
   * A host that throws fails the turn with its message.
   */
  instructions?(session: HostSession, env: unknown): Promise<string | undefined>;
}

/** One agent session, as the host's tools, gate and hooks see it. */
export interface HostSession {
  user: string;
  workspace: string;
  project: string;
  /** The agent session's id. */
  session: string;
  /** The session's agent. */
  agent: string;
}

/** What a host tool's call gets beside its arguments: who called, and when to stop. */
export interface HostToolContext extends HostSession {
  /** The turn the call belongs to (for a call replayed after an approval, the answer's turn). */
  turn?: string;
  /**
   * Aborted when the turn is: the tool stops what it does. A call replayed after an approval gets
   * a signal that is not aborted yet (statewalker/statewalker-ai#134).
   */
  signal: AbortSignal;
}

/** A tool the host runs for the agent. */
export interface EmbeddingHostTool {
  /** Unique among the session's tools (the harness's are `memory`, `db.*`, `tasks.*`, ...). */
  name: string;
  description: string;
  /** A closed JSON Schema object for the tool's input. */
  parameters: Record<string, unknown>;
  /** Read tools may run in parallel with others of their batch; the default is one at a time. */
  executionMode?: "parallel" | "sequential";
  execute(
    args: Record<string, unknown>,
    context: HostToolContext,
  ): Promise<{ output: string; isError?: boolean }>;
}

/** One run of a host's command, as the shell gives it. */
export interface HostCommandRun {
  /** The arguments after the command's name, as the shell read them. */
  args: string[];
  /** What was piped into it, as text. */
  stdin?: string;
  /** The shell's working directory. */
  cwd: string;
  /** The shell's exported variables. */
  env?: Record<string, string>;
}

/** A command of the `bash` tool that the host runs. */
export interface EmbeddingHostCommand {
  /** Letters, digits, `.`, `_`, `+` and `-`; unique in the shell. */
  name: string;
  /** Its output, as a program's. One that throws fails with its message (exit code 126). */
  run(
    run: HostCommandRun,
    context: HostToolContext,
  ): Promise<{ stdout?: string; stderr?: string; exitCode?: number }>;
}

/** One tool call, as the host's gate decides it. */
export interface HostToolCall extends HostSession {
  /** The turn the call belongs to (none for a call through the session's MCP endpoint). */
  turn?: string;
  tool: string;
  args: Record<string, unknown>;
  /**
   * Whose tool it is: `host` (the host's own), `harness` (memory, databases, tasks, sessions,
   * sub-agents), `files` (the file and shell tools), or a plugin tool's route (`rest`, `mcp`,
   * `native`, ...).
   */
  kind: string;
  /**
   * The session's mode, a preset of the harness's own checks (`default`, `acceptEdits`, `plan`,
   * `auto`, `dontAsk`, `bypassPermissions`, or the deployment's): the host may follow it.
   */
  mode: string;
}

/** The host gate's answer to one tool call. */
export type HostGateAnswer =
  | { decision: "allow" }
  | { decision: "deny"; reason: string }
  | { decision: "ask"; reason: string };

const KEY = Symbol.for("@statewalker/ai-host-do/embedding-host");
type Holder = { [KEY]?: EmbeddingHost };

/** Installs this realm's embedding host; `undefined` withdraws it. */
export function installEmbeddingHost(host: EmbeddingHost | undefined): void {
  const g = globalThis as Holder;
  if (host) g[KEY] = host;
  else delete g[KEY];
}

/** This realm's embedding host, when one is installed. */
export function embeddingHost(): EmbeddingHost | undefined {
  return (globalThis as Holder)[KEY];
}

/**
 * The role source of an embedding host's members (first in a Workspace DO's chain). A project's own
 * roles are defined in its roles file, as for the other sources.
 */
export function hostRoleSource(
  host: EmbeddingHost & Required<Pick<EmbeddingHost, "members">>,
  workspace: string,
  env: unknown,
  readText: (path: string) => Promise<string | undefined>,
  systemFolder: string,
): RoleSource {
  const members = (project: string) => host.members(workspace, project, env);
  return {
    members,
    async access(project, user) {
      const all = await members(project);
      if (!all) return undefined;
      const roles = Object.hasOwn(all, user) ? (all[user] ?? []) : [];
      const definitions =
        roles.length === 0
          ? {}
          : parseRolesFile(await readText(rolesFilePath(project, systemFolder)));
      return { roles, definitions };
    },
    async workspaceRoles(user) {
      const all = await members("");
      return all && Object.hasOwn(all, user) ? (all[user] ?? []) : [];
    },
  };
}

/**
 * The deployment secrets of a workspace: an embedding host's, then the ones DEPLOYMENT_SECRETS
 * declares (`declared`), as one set. A host secret with a bad name or binding is left out, with a
 * warning.
 */
export async function hostSecrets(
  host: EmbeddingHost | undefined,
  workspace: string,
  env: unknown,
  declared: { info: SecretInfo[]; open(name: string): ResolvedSecret | undefined },
): Promise<{ info: SecretInfo[]; open(name: string): ResolvedSecret | undefined }> {
  if (!host?.secrets) return declared;
  const own = new Map<string, ResolvedSecret>();
  for (const [name, secret] of Object.entries((await host.secrets(workspace, env)) ?? {})) {
    try {
      const bindings = checkBinding({ plugins: secret.plugins, hosts: secret.hosts });
      if (typeof secret.value !== "string" || !secret.value) continue;
      own.set(checkSecretName(name), { name, level: "deployment", value: secret.value, bindings });
    } catch (e) {
      console.warn(`the embedding host's secret ${name}: ${String((e as Error)?.message ?? e)}`);
    }
  }
  return {
    info: [
      ...[...own.values()].map((s) => ({
        name: s.name,
        level: "deployment" as const,
        scope: "",
        bindings: s.bindings,
        updated: 0,
      })),
      ...declared.info.filter((i) => !own.has(i.name)),
    ],
    open: (name) => own.get(name) ?? declared.open(name),
  };
}
