import { describe, it, expect } from "vitest";
import { createPinoLogger } from "./pino-logger.js";

/** A capturing pino destination: collects each NDJSON line pino writes. */
function capture(): { lines: string[]; destination: { write(chunk: string): void } } {
  const lines: string[] = [];
  return { lines, destination: { write: (chunk: string) => lines.push(chunk) } };
}

/** pino's numeric level codes (the wire form of our string levels). */
const LEVEL_CODE = { debug: 20, info: 30, warn: 40, error: 50 } as const;

describe("createPinoLogger", () => {
  it("emits one NDJSON line per event with level, msg and structured fields", () => {
    const { lines, destination } = capture();
    const logger = createPinoLogger({ level: "debug", destination });

    logger.log("info", "player.join", { room: "A", player: "p1" });

    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0]!);
    expect(record).toMatchObject({
      level: LEVEL_CODE.info,
      msg: "player.join",
      room: "A",
      player: "p1",
    });
    expect(typeof record.time).toBe("number");
  });

  it("maps all four levels onto pino's numeric level codes", () => {
    const { lines, destination } = capture();
    const logger = createPinoLogger({ level: "debug", destination });

    logger.log("debug", "d");
    logger.log("info", "i");
    logger.log("warn", "w");
    logger.log("error", "e");

    const records = lines.map((l) => JSON.parse(l));
    expect(records.map((r) => [r.msg, r.level])).toEqual([
      ["d", LEVEL_CODE.debug],
      ["i", LEVEL_CODE.info],
      ["w", LEVEL_CODE.warn],
      ["e", LEVEL_CODE.error],
    ]);
  });

  it("drops events below the configured level", () => {
    const { lines, destination } = capture();
    const logger = createPinoLogger({ level: "warn", destination });

    logger.log("debug", "d"); // dropped
    logger.log("info", "i"); // dropped
    logger.log("warn", "w"); // kept
    logger.log("error", "e"); // kept

    expect(lines.map((l) => JSON.parse(l).msg)).toEqual(["w", "e"]);
  });

  it("defaults level to info (dropping debug) and works with no fields", () => {
    const { lines, destination } = capture();
    const logger = createPinoLogger({ destination });

    logger.log("debug", "d"); // dropped at default info level
    logger.log("info", "server.listening"); // kept, no fields

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: LEVEL_CODE.info, msg: "server.listening" });
  });

  it("constructs against pino's default stdout destination when none is given", () => {
    // Exercises the `destination === undefined` branch (construction only — no
    // log call, so nothing is written to the test runner's stdout).
    expect(() => createPinoLogger()).not.toThrow();
    expect(() => createPinoLogger({ level: "error" })).not.toThrow();
  });
});
