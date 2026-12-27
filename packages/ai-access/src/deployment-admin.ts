// The deployment's admin capability (ADR app-images-as-git-layers, section 6;
// statewalker/statewalker-root#818). Each deployment keeps one git object store for its images and
// published layers; only a deployment admin writes its `refs/images/*` and `refs/layers/*`. The
// deployment's admin key (not any workspace's root key) signs one capability per admin, and every
// publishing call presents it: the check reads the admin from the root-signed authority block and
// runs every block's checks, so a holder may narrow it (`check if ref($r), $r.starts_with(...)`)
// and no later block widens it. A workspace's capabilities are signed by other keys and so never
// publish.
import {
  Biscuit,
  fromBase64,
  generateKeypair,
  type Keypair,
  toBase64,
  type VerifiedBiscuit,
} from "@statewalker/webrun-biscuit";
import type { AuthorityOptions, StoredRootKey } from "./capabilities.js";
import { codedError } from "./errors.js";

/** The namespaces of the deployment's store an admin publishes to. */
export const PUBLISHED_REF_PREFIXES = ["refs/layers/", "refs/images/"] as const;

/** An admin's name: one segment, as user names are. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;

/** A published ref: under one of the prefixes, no empty, `.` or `..` segment, nothing git refuses. */
function publishedRef(ref: string): boolean {
  if (typeof ref !== "string" || ref.length > 1024) return false;
  if (!PUBLISHED_REF_PREFIXES.some((p) => ref.startsWith(p))) return false;
  const parts = ref.split("/");
  return parts.every(
    (p) =>
      p.length > 0 &&
      p !== "." &&
      p !== ".." &&
      !p.startsWith(".") &&
      !p.endsWith(".lock") &&
      // biome-ignore lint/suspicious/noControlCharactersInRegex: git refuses control characters in ref names
      !/[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{/.test(p),
  );
}

// The authority block of an admin capability: its holder is a deployment admin.
const ADMIN_BLOCK = "deployment_admin({admin});";

// The publishing call's facts, which the capability's checks see.
const PUBLISH_FACTS = `operation("publish");
ref({ref});
allow if deployment_admin($a);`;

const term = (t: unknown) => (t as { v: unknown }).v;

/** The authority of one deployment over its store: its admin key, minting and checking. */
export class DeploymentAdmin {
  readonly #keys: Keypair;
  readonly #isRevoked: (ids: readonly string[]) => boolean;

  private constructor(keys: Keypair, options: AuthorityOptions) {
    this.#keys = keys;
    this.#isRevoked = options.isRevoked ?? (() => false);
  }

  /** A new admin key, as the deployment keeps it among its secrets. */
  static generate(): StoredRootKey {
    const kp = generateKeypair();
    return { secret: toBase64(kp.secretKey), public: toBase64(kp.publicKey) };
  }

  static fromStored(stored: StoredRootKey, options: AuthorityOptions = {}): DeploymentAdmin {
    return new DeploymentAdmin(
      { secretKey: fromBase64(stored.secret), publicKey: fromBase64(stored.public) },
      options,
    );
  }

  /** The capability of one deployment admin. */
  mintAdmin(admin: string): string {
    if (!NAME.test(admin)) throw codedError("EINVAL", "invalid admin name");
    return Biscuit.build(this.#keys.secretKey, ADMIN_BLOCK, { params: { admin } }).toBase64();
  }

  async #verify(capability: string): Promise<VerifiedBiscuit> {
    let verified: VerifiedBiscuit;
    try {
      verified = await Biscuit.fromBase64(capability).verifyAsync(this.#keys.publicKey);
    } catch {
      throw codedError("EACCES", "not a capability of this deployment's admins");
    }
    if (this.#isRevoked(verified.revocationIds)) throw codedError("EACCES", "revoked capability");
    return verified;
  }

  /** Every block's revocation id of an admin capability: listing any of them stops it. */
  async revocationIdsOf(capability: string): Promise<string[]> {
    return [...(await this.#verify(capability)).revocationIds];
  }

  /**
   * Checks that `capability` lets its holder publish `ref` (a layer's `refs/layers/<inputs>` or an
   * image's `refs/images/<name>/<tag>`) to the deployment's store, and names the admin. Anything
   * else is refused with `EACCES` before the store is touched: a capability another key signed (a
   * workspace's), one revoked, one naming no admin, one whose blocks' checks refuse this ref, and
   * a ref outside the two namespaces.
   */
  async authorizePublish(capability: string, request: { ref: string }): Promise<{ admin: string }> {
    if (!publishedRef(request.ref))
      throw codedError(
        "EACCES",
        `only refs/layers/* and refs/images/* are published, not '${request.ref}'`,
      );
    const verified = await this.#verify(capability);
    let admin: unknown;
    try {
      const world = verified.evaluate(PUBLISH_FACTS, { params: { ref: request.ref } });
      if (world.result.kind === "ok")
        admin = world.query("a($a) <- deployment_admin($a)")[0]?.terms[0];
    } catch {
      // falls through to the refusal
    }
    if (admin === undefined)
      throw codedError("EACCES", `the capability does not let its holder publish ${request.ref}`);
    return { admin: String(term(admin)) };
  }
}
