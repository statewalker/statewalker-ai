interface Realm {
  navigator?: { userAgent?: string };
  WorkerGlobalScope?: unknown;
}

/**
 * Whether this runtime's Worker Loader runs approved bundles only (#94): CellB on Node or on Bun
 * (statewalker/statewalker-root#938), where a loaded isolate is a thread of the host's own
 * process and reads its files and environment. Such a realm has no `WorkerGlobalScope`, which
 * workerd's and a page's Workers have. Its user agent is Node's or Bun's in older versions of
 * CellB, and workerd's since CellB gives Workers workerd's `navigator`, so the agent alone does
 * not tell them apart (statewalker/statewalker-root#1190). CellD's is its own.
 */
export function isolatesApprovedOnly(realm: Realm = globalThis as Realm): boolean {
  const ua = realm.navigator?.userAgent ?? "";
  return /^(Node\.js|Bun)\//.test(ua) || (ua === "Cloudflare-Workers" && !realm.WorkerGlobalScope);
}
