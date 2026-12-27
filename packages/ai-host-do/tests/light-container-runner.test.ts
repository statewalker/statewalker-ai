// The light container runner (statewalker/statewalker-root#418): every run's container is
// destroyed, however the run ends, and the script argument is made absolute against the working
// directory (statewalker/webrun-capabilities#17), whatever options come before it.
import { installLightContainerEngines } from "@statewalker/ai-environment";
import { afterEach, describe, expect, it, vi } from "vitest";

const containers: { destroyed: number }[] = [];
let exec: () => Promise<unknown>;

vi.mock("@statewalker/webrun-light-container", () => ({
  PYTHON_WORKERS: Symbol("python-workers"),
  createLightContainer: () => {
    const c = { destroyed: 0 };
    containers.push(c);
    return {
      start: async () => {},
      exec: () => exec(),
      destroy: async () => {
        c.destroyed++;
      },
    };
  },
}));

const { runInLightContainer, scriptAbsolute } = await import("../src/light-container-runner.js");

const run = () =>
  runInLightContainer(
    {},
    {
      command: "python",
      args: ["rw.py"],
      cwd: "/p",
      files: {},
      timeoutMs: 5000,
      charge: async () => {},
      record: async () => {},
    },
  );

describe("runInLightContainer", () => {
  afterEach(() => {
    containers.length = 0;
    installLightContainerEngines(undefined);
  });

  it("destroys the container when the run ends normally", async () => {
    installLightContainerEngines({ python: {} });
    exec = async () => ({ exitCode: 0, stdout: "ok", stderr: "", timedOut: false });
    expect(await run()).toMatchObject({ exitCode: 0, stdout: "ok" });
    expect(containers.map((c) => c.destroyed > 0)).toEqual([true]);
  });

  it("destroys the container when the run rejects (a file the engine could not load)", async () => {
    installLightContainerEngines({ python: {} });
    exec = async () => Promise.reject(new Error("ENOENT: '/p/gone.txt'"));
    await expect(run()).rejects.toThrow(/ENOENT/);
    expect(containers.map((c) => c.destroyed > 0)).toEqual([true]);
  });
});

describe("scriptAbsolute", () => {
  it("makes a bare script absolute against the working directory", () => {
    expect(scriptAbsolute(["rw.py", "a"], "/p")).toEqual(["/p/rw.py", "a"]);
  });

  it("finds the script after options that take a value (-W, -X)", () => {
    expect(scriptAbsolute(["-W", "ignore", "rw.py"], "/p")).toEqual(["-W", "ignore", "/p/rw.py"]);
    expect(scriptAbsolute(["-X", "utf8", "-u", "rw.py", "x"], "/p/")).toEqual([
      "-X",
      "utf8",
      "-u",
      "/p/rw.py",
      "x",
    ]);
  });

  it("leaves -c, -m, stdin and absolute scripts as they are", () => {
    expect(scriptAbsolute(["-c", "print(1)"], "/p")).toEqual(["-c", "print(1)"]);
    expect(scriptAbsolute(["-W", "ignore", "-m", "mod"], "/p")).toEqual([
      "-W",
      "ignore",
      "-m",
      "mod",
    ]);
    expect(scriptAbsolute(["-"], "/p")).toEqual(["-"]);
    expect(scriptAbsolute(["/abs.py"], "/p")).toEqual(["/abs.py"]);
  });
});
