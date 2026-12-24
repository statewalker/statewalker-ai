// The deployment's admin capability (ADR app-images-as-git-layers, section 6;
// statewalker/statewalker-root#818): only a deployment admin writes `refs/images/*` and
// `refs/layers/*` in the deployment's store, checked by a Biscuit capability signed with the
// deployment's own admin key on every publishing call.
import { Biscuit } from "@statewalker/webrun-biscuit";
import { describe, expect, it } from "vitest";
import { DeploymentAdmin, WorkspaceAuthority } from "../src/index.js";

const deployment = DeploymentAdmin.fromStored(DeploymentAdmin.generate());

describe("the deployment's admin capability", () => {
  it("lets an admin publish a layer or an image, and names the admin", async () => {
    const capability = deployment.mintAdmin("ops");
    expect(
      await deployment.authorizePublish(capability, { ref: "refs/layers/sha256-ab12" }),
    ).toEqual({ admin: "ops" });
    expect(
      await deployment.authorizePublish(capability, { ref: "refs/images/projects/alpha/1.0" }),
    ).toEqual({ admin: "ops" });
  });

  it("refuses a capability the deployment's admin key did not sign", async () => {
    const other = DeploymentAdmin.fromStored(DeploymentAdmin.generate());
    const workspace = WorkspaceAuthority.fromStored(WorkspaceAuthority.generate());
    for (const capability of [
      other.mintAdmin("ops"),
      workspace.mintUser("ops"),
      "not a capability",
      "",
    ])
      await expect(
        deployment.authorizePublish(capability, { ref: "refs/layers/sha256-ab12" }),
      ).rejects.toMatchObject({ code: "EACCES" });
  });

  it("refuses a capability signed by the admin key that names no admin", async () => {
    const stored = DeploymentAdmin.generate();
    const admin = DeploymentAdmin.fromStored(stored);
    const { fromBase64 } = await import("@statewalker/webrun-biscuit");
    const user = Biscuit.build(fromBase64(stored.secret), 'user("ops");').toBase64();
    await expect(
      admin.authorizePublish(user, { ref: "refs/layers/sha256-ab12" }),
    ).rejects.toMatchObject({ code: "EACCES" });
  });

  it("honours the holder's narrowing blocks, and no later block widens them", async () => {
    const narrowed = Biscuit.fromBase64(deployment.mintAdmin("ops"))
      .attenuate('check if ref($r), $r.starts_with("refs/images/plugins/");')
      .toBase64();
    await expect(
      deployment.authorizePublish(narrowed, { ref: "refs/images/plugins/search/1.0" }),
    ).resolves.toEqual({ admin: "ops" });
    await expect(
      deployment.authorizePublish(narrowed, { ref: "refs/layers/sha256-ab12" }),
    ).rejects.toMatchObject({ code: "EACCES" });
    // A later block claiming admin facts cannot undo the earlier check.
    const widened = Biscuit.fromBase64(narrowed)
      .attenuate('deployment_admin("root");\nref("refs/images/plugins/x");')
      .toBase64();
    await expect(
      deployment.authorizePublish(widened, { ref: "refs/layers/sha256-ab12" }),
    ).rejects.toMatchObject({ code: "EACCES" });
  });

  it("refuses a revoked capability", async () => {
    const revoked = new Set<string>();
    const stored = DeploymentAdmin.generate();
    const admin = DeploymentAdmin.fromStored(stored, {
      isRevoked: (ids) => ids.some((id) => revoked.has(id)),
    });
    const capability = admin.mintAdmin("ops");
    await admin.authorizePublish(capability, { ref: "refs/layers/sha256-ab12" });
    for (const id of await admin.revocationIdsOf(capability)) revoked.add(id);
    await expect(
      admin.authorizePublish(capability, { ref: "refs/layers/sha256-ab12" }),
    ).rejects.toMatchObject({ code: "EACCES" });
  });

  it("publishes only to refs/layers/ and refs/images/", async () => {
    const capability = deployment.mintAdmin("ops");
    for (const ref of ["refs/heads/main", "HEAD", "refs/layers/../heads/main", "refs/tags/x"])
      await expect(deployment.authorizePublish(capability, { ref })).rejects.toMatchObject({
        code: "EACCES",
      });
  });
});
