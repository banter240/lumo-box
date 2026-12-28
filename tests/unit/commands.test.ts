import { describe, it, expect } from "vitest";
import { isCommand, tryExecuteCommand } from "../../src/app/commands.js";
import { Role, type Turn } from "../../src/lumo-client/index.js";

/**
 * A user turn that only starts with `/` is not a command: file paths and
 * other slash-leading text (e.g. the path OpenCode puts above an image
 * marker) must reach the model, and an image turn is never a command.
 */
describe("command detection", () => {
  it("recognises real slash commands and the wakeword form", () => {
    expect(isCommand("/help")).toBe(true);
    expect(isCommand("/save my chat")).toBe(true);
    expect(isCommand("  /title New name")).toBe(true);
    expect(isCommand("/private")).toBe(true);
    expect(isCommand("lumo_box help")).toBe(true);
  });

  it("does not treat slash-leading paths or prose as commands", () => {
    expect(isCommand("/var/tmp/shot.png")).toBe(
      false,
    );
    expect(isCommand("/mnt/data/report.md")).toBe(false);
    expect(isCommand("/etc/hosts")).toBe(false);
    expect(isCommand("/")).toBe(false);
    expect(isCommand("/unknown-command")).toBe(false);
    expect(isCommand("lumo_box")).toBe(false);
  });
});

describe("tryExecuteCommand", () => {
  it("lets an image turn with a path as its text reach the model", async () => {
    const turn = {
      role: Role.User,
      content:
        '/var/tmp/shot.png\n<lumo-image id="83933ea0-394c-69e5-34b7-6bc3e1746922" source="user" />',
      images: [
        {
          encrypted: false,
          image_id: "83933ea0-394c-69e5-34b7-6bc3e1746922",
          data: "iVBORw0KGgo=",
        },
      ],
    } as unknown as Turn;
    expect(
      await tryExecuteCommand([turn], { syncInitialized: false }),
    ).toBeUndefined();
  });

  it("still runs a command in a plain user turn", async () => {
    const turn = { role: Role.User, content: "/help" } as unknown as Turn;
    const result = await tryExecuteCommand([turn], { syncInitialized: false });
    expect(result?.isCommand).toBe(true);
    expect(result?.response).toContain("/help");
  });
});
