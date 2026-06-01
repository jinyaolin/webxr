import { pino } from "pino";
import type { Logger, LogFields, LogLevel } from "./logger.js";

/**
 * A `pino`-backed {@link Logger} for the transport boundary — the concrete sink
 * behind the pure logging seam (Phase 2「基礎可觀測性（結構化日誌）」). It lives
 * OUTSIDE the barrel and is never imported by the pure brains: it pulls `pino`
 * and does real I/O, exactly like the `ws` transports. Wire it into a transport's
 * `logger` option at an entrypoint (`dev-server.ts` / production), where logs
 * actually want to leave the process.
 *
 * Maps our four levels onto pino's level methods and emits one NDJSON line per
 * event — `{ level, time, ...fields, msg: event }` — so each structured `event`
 * name stays a queryable field rather than an interpolated sentence. Tests pass a
 * capturing `destination` to assert the serialised output without writing to
 * stdout.
 */
export interface PinoLoggerOptions {
  /** Minimum level emitted; anything below is dropped. Default `"info"`. */
  level?: LogLevel;
  /**
   * Where NDJSON lines go. Default is pino's own stdout destination; tests pass a
   * capturing object so output can be asserted without touching stdout.
   */
  destination?: { write(chunk: string): void };
}

/** Build a pino-backed `Logger`. With no options it logs `info`+ to stdout. */
export function createPinoLogger(options: PinoLoggerOptions = {}): Logger {
  const { level = "info", destination } = options;
  // pino's second arg is the destination stream; omit it to default to stdout.
  const sink = destination === undefined ? pino({ level }) : pino({ level }, destination);
  return {
    log(lvl: LogLevel, event: string, fields: LogFields = {}): void {
      // pino's signature is `level(mergingObject, message)`; an exhaustive switch
      // keeps the union of method call-signatures from confusing the type-checker.
      switch (lvl) {
        case "debug":
          sink.debug(fields, event);
          break;
        case "info":
          sink.info(fields, event);
          break;
        case "warn":
          sink.warn(fields, event);
          break;
        case "error":
          sink.error(fields, event);
          break;
      }
    },
  };
}
