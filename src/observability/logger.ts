/**
 * Structured-logging contract — the seam between the *transport boundary* (where
 * sockets accept connections, parse untrusted bytes, and broadcast directives)
 * and a real log sink. It is the observability analogue of `XrSceneHost` /
 * `AssetSource`: the pure brains (`RoomServerLogic`, `RoomRegistry`,
 * `RoomClientLogic`) NEVER take a `Logger` — they stay deterministic, clock-free
 * and I/O-free so they remain T1 unit-testable; only the thin `ws` (and later
 * Colyseus) transports emit structured events through this interface. The
 * concrete `pino` sink (`pino-logger.ts`) does real I/O and is kept OUT of the
 * barrel, exactly like the `ws` transports themselves.
 *
 * Logging is strictly opt-in: a transport defaults to `NULL_LOGGER`, so nothing
 * is emitted unless a sink is wired in (e.g. in `dev-server.ts` or a production
 * entrypoint). Tests inject `MemoryLogger` to assert which boundary events fired,
 * and with what fields, without touching stdout.
 *
 * Realises Phase 2「基礎可觀測性（結構化日誌）」/ 規格 §5.2 (the observability
 * cross-cutting concern), kept pure so the brains never depend on it.
 */

/** Severity of a structured event (maps 1:1 onto pino's level methods). */
export type LogLevel = "debug" | "info" | "warn" | "error";

/** Arbitrary structured context attached to an event (serialised as JSON fields). */
export type LogFields = Readonly<Record<string, unknown>>;

/**
 * A structured logger: every entry is a stable, low-cardinality `event` name
 * (`"player.join"`, `"message.rejected"`, …) plus a `level` and structured
 * `fields` — never an interpolated human sentence, so logs stay queryable.
 */
export interface Logger {
  log(level: LogLevel, event: string, fields?: LogFields): void;
}

/** The no-op default — logging is opt-in, so an unwired transport emits nothing. */
export const NULL_LOGGER: Logger = { log() {} };

/** One captured structured event (what `MemoryLogger` collects). */
export interface LogRecord {
  readonly level: LogLevel;
  readonly event: string;
  readonly fields: LogFields;
}

/**
 * In-memory `Logger` for tests: records every event so integration tests can
 * assert which boundary events fired (and with what fields) without real I/O or
 * stdout noise. Pure and deterministic — no pino, no streams.
 */
export class MemoryLogger implements Logger {
  readonly records: LogRecord[] = [];

  log(level: LogLevel, event: string, fields: LogFields = {}): void {
    this.records.push({ level, event, fields });
  }

  /** Every record matching `event`, in emission order (a convenience for tests). */
  withEvent(event: string): readonly LogRecord[] {
    return this.records.filter((r) => r.event === event);
  }
}
