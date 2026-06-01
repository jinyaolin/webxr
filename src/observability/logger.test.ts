import { describe, it, expect } from "vitest";
import { NULL_LOGGER, MemoryLogger } from "./logger.js";
import type { Logger } from "./logger.js";

describe("NULL_LOGGER", () => {
  it("is a no-op: swallows events without throwing and records nothing observable", () => {
    // The opt-in default — an unwired transport must emit nothing, ever.
    expect(() => {
      NULL_LOGGER.log("info", "player.join", { room: "A", player: "p1" });
      NULL_LOGGER.log("error", "boom");
    }).not.toThrow();
  });

  it("satisfies the Logger contract (usable wherever a Logger is expected)", () => {
    const logger: Logger = NULL_LOGGER;
    expect(() => logger.log("warn", "x")).not.toThrow();
  });
});

describe("MemoryLogger", () => {
  it("captures level, event and fields in emission order", () => {
    const mem = new MemoryLogger();
    mem.log("info", "player.join", { room: "A", player: "p1" });
    mem.log("warn", "player.refused", { room: "A", player: "carol", reason: "room_full" });

    expect(mem.records).toEqual([
      { level: "info", event: "player.join", fields: { room: "A", player: "p1" } },
      {
        level: "warn",
        event: "player.refused",
        fields: { room: "A", player: "carol", reason: "room_full" },
      },
    ]);
  });

  it("defaults fields to an empty object when none are given", () => {
    const mem = new MemoryLogger();
    mem.log("debug", "server.listening");
    expect(mem.records).toEqual([{ level: "debug", event: "server.listening", fields: {} }]);
  });

  it("withEvent filters to matching events in order", () => {
    const mem = new MemoryLogger();
    mem.log("info", "player.join", { player: "p1" });
    mem.log("info", "player.leave", { player: "p1" });
    mem.log("info", "player.join", { player: "p2" });

    expect(mem.withEvent("player.join")).toEqual([
      { level: "info", event: "player.join", fields: { player: "p1" } },
      { level: "info", event: "player.join", fields: { player: "p2" } },
    ]);
    expect(mem.withEvent("nope")).toEqual([]);
  });
});
