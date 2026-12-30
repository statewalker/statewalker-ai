export interface Realm {
  navigator?: { userAgent?: string };
  WorkerGlobalScope?: unknown;
  process?: { execPath?: string };
}

const userAgent = (realm: Realm) => realm.navigator?.userAgent ?? "";

/**
 * Whether this realm runs in the process of a Node or Bun server: CellB on Node or on Bun
 * (statewalker/statewalker-root#938), with node:https, node:dns and the host's files.
 *
 * The mark is the host's real `process`, which names the program it runs (`execPath`). The user
 * agent alone does not tell: CellB may give its Workers workerd's (statewalker/statewalker-root#1190).
 * The `process` of workerd, Cloudflare and CellD has an empty `execPath`.
 */
export function inHostProcess(realm: Realm = globalThis as Realm): boolean {
  return !!realm.process?.execPath || /^(Node\.js|Bun)\//.test(userAgent(realm));
}

/**
 * Whether this runtime's Worker Loader runs approved bundles only (#94): in a Node or Bun server's
 * process, where a loaded isolate is a thread of that process and reads its files and environment.
 * A realm that calls itself workerd but has neither its `WorkerGlobalScope` nor a `process` that
 * tells (CellD's does) is held to approved bundles too.
 */
export function isolatesApprovedOnly(realm: Realm = globalThis as Realm): boolean {
  if (inHostProcess(realm)) return true;
  return (
    userAgent(realm) === "Cloudflare-Workers" &&
    !realm.WorkerGlobalScope &&
    realm.process?.execPath === undefined
  );
}

/** Whether this runtime has Python Workers: workerd and Cloudflare. */
export function hasPythonWorkers(realm: Realm = globalThis as Realm): boolean {
  return userAgent(realm) === "Cloudflare-Workers" && !inHostProcess(realm);
}
