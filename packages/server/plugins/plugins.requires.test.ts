/**
 * What a plugin needs: `registerPlugin(..., { requires })`, and `requires`
 * (or `cap:` tokens) in a SKILL.md, which makes it unavailable to this
 * server's agent while its command still routes.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerPlugin } from "./make-plugin";
import { docCapabilities } from "./plugin-docs";
import { discoverAll } from "./plugins.loader";
import { onCommand } from "./triggers";
import { platformCapability, withPlatform } from "../runtime/runtime.config";

describe("registerPlugin requires", () => {
  const handlers = { go: onCommand("go", async () => "ok") };
  it("keeps the list", () => {
    expect(registerPlugin("p", handlers, { requires: ["mac-apps"] }).requires).toEqual(["mac-apps"]);
    expect(registerPlugin("p", handlers).requires).toBeUndefined();
  });
  it("rejects something that is not a plain name", () => {
    expect(() => registerPlugin("p", handlers, { requires: ["mac apps"] })).toThrow(/plain name/);
  });
});

describe("SKILL.md requires", () => {
  it("reads a top-level list, a string, and cap: tokens", () => {
    expect(docCapabilities({ requires: ["mac-apps", "shell"] })).toEqual(["mac-apps", "shell"]);
    expect(docCapabilities({ requires: "mac-apps, shell" })).toEqual(["mac-apps", "shell"]);
    expect(
      docCapabilities({
        requires: ["mac-apps"],
        metadata: { "laika-requires": "env:FOO cap:mac-apps cap:camera bin:jq" },
      }),
    ).toEqual(["mac-apps", "camera"]);
    expect(docCapabilities({})).toEqual([]);
  });

  it("is unavailable here without them, and its command carries them", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "laika-req-"));
    const dir = path.join(root, "safari");
    fs.mkdirSync(dir);
    fs.writeFileSync(
      path.join(dir, "SKILL.md"),
      "---\nname: safari\ndescription: Drive the browser.\nrequires: [mac-apps]\n---\nDo it.\n",
    );
    try {
      const without = await discoverAll([], [root], undefined, ["linux"]);
      expect(without.docs[0]).toMatchObject({
        available: false,
        requires: ["mac-apps"],
        reason: "needs mac-apps, which this server does not have",
      });
      expect(without.skills.find((s) => s.name === "safari")?.requires).toEqual(["mac-apps"]);
      const withIt = await discoverAll([], [root], undefined, ["mac-apps"]);
      expect(withIt.docs[0]?.available).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("platform capability", () => {
  it("adds macos or linux once", () => {
    expect(platformCapability("darwin")).toBe("macos");
    expect(platformCapability("linux")).toBe("linux");
    expect(platformCapability("win32")).toBeNull();
    expect(withPlatform(["a"], "darwin")).toEqual(["a", "macos"]);
    expect(withPlatform(["macos"], "darwin")).toEqual(["macos"]);
    expect(withPlatform(["a"], "win32")).toEqual(["a"]);
  });
});
