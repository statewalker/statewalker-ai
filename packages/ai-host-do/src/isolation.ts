interface Realm {
  navigator?: { userAgent?: string };
  WorkerGlobalScope?: unknown;
  process?: { execPath?: string };
}

/**
 * Whether this runtime's Worker Loader runs approved bundles only (#94): CellB on Node or on Bun
 * (statewalker/statewalker-root#938), where a loaded isolate is a thread of the host's own
 * process and reads its files and environment.
 *
 * The mark is the host's real `process`, which names the program it runs (`execPath`). The user
 * agent alone does not tell: CellB may give its Workers workerd's (statewalker/statewalker-root#1190).
 * workerd and a page's Workers have a `WorkerGlobalScope`; CellD has none, and its own `process`
 * has an empty `execPath`. A realm with neither mark that calls itself workerd is held to
 * approved bundles.
 */
export function isolatesApprovedOnly(realm: Realm = globalThis as Realm): boolean {
  const ua = realm.navigator?.userAgent ?? "";
  const execPath = realm.process?.execPath;
  if (execPath || /^(Node\.js|Bun)\//.test(ua)) return true;
  return ua === "Cloudflare-Workers" && !realm.WorkerGlobalScope && execPath === undefined;
}
