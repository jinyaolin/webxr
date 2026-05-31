/**
 * Authoritative scene-switch handshake (synchronized switching consistency).
 *
 * When a `loadScene` intent reaches the server (see the interpreter's Intent /
 * SceneRuntime.sendSceneChangeIntent), the room must move *everyone* to the new
 * scene together — nobody left stuck on the old one. This coordinator runs the
 * "all-ready" handshake: broadcast prepare → wait for every player to report
 * ready → broadcast commit. If a player can't get ready before the deadline the
 * switch is ABORTED and the room stays on the current scene (keeping the group
 * together is preferred over stranding a laggard). A player leaving during the
 * handshake stops blocking the switch.
 *
 * The core is a pure reducer with time injected via events (no real clock), so
 * the whole state machine is deterministic and headless-testable.
 */

export interface IdleState {
  phase: "idle";
  currentScene: string;
}

export interface PreparingState {
  phase: "preparing";
  currentScene: string;
  toScene: string;
  /** Players that must report ready before the switch commits. */
  expected: string[];
  /** Players that have reported ready for `toScene`. */
  ready: string[];
  /** Absolute timestamp after which the switch aborts. */
  deadline: number;
}

export type RoomState = IdleState | PreparingState;

export type CoordinatorEvent =
  | { type: "requestSwitch"; toScene: string; players: string[]; deadline: number }
  | { type: "playerJoined"; playerId: string }
  | { type: "playerReady"; playerId: string; scene: string }
  | { type: "playerCannotPrepare"; playerId: string; scene: string }
  | { type: "playerLeft"; playerId: string }
  | { type: "tick"; now: number };

/** Why a switch aborted: the deadline passed, or a player can't load the scene. */
export type AbortReason = "timeout" | "cannot_prepare";

export type Broadcast =
  | { type: "prepareScene"; scene: string; players: string[] }
  | { type: "commitScene"; scene: string }
  | { type: "abortSwitch"; scene: string; reason: AbortReason };

export interface ReduceResult {
  state: RoomState;
  broadcasts: Broadcast[];
}

export function initialRoomState(currentScene: string): RoomState {
  return { phase: "idle", currentScene };
}

function unique(ids: string[]): string[] {
  return [...new Set(ids)];
}

function allReady(expected: readonly string[], ready: readonly string[]): boolean {
  return expected.every((player) => ready.includes(player));
}

function commit(toScene: string): ReduceResult {
  return {
    state: { phase: "idle", currentScene: toScene },
    broadcasts: [{ type: "commitScene", scene: toScene }],
  };
}

const NO_CHANGE = (state: RoomState): ReduceResult => ({ state, broadcasts: [] });

export function reduce(state: RoomState, event: CoordinatorEvent): ReduceResult {
  switch (event.type) {
    case "requestSwitch": {
      // One switch at a time; ignore a new request while a handshake is running.
      if (state.phase !== "idle") return NO_CHANGE(state);
      if (event.toScene === state.currentScene) return NO_CHANGE(state);
      const expected = unique(event.players);
      // No one to wait on — switch is trivially complete.
      if (expected.length === 0) return commit(event.toScene);
      return {
        state: {
          phase: "preparing",
          currentScene: state.currentScene,
          toScene: event.toScene,
          expected,
          ready: [],
          deadline: event.deadline,
        },
        broadcasts: [
          { type: "prepareScene", scene: event.toScene, players: expected },
        ],
      };
    }

    case "playerJoined": {
      // A player arriving mid-handshake must JOIN the in-flight switch, not sit
      // it out: track them as expected (so the room still waits for everyone —
      // 全員就緒) and tell them to prepare the incoming scene. Otherwise the
      // switch could commit without them, stranding them on the old scene. When
      // idle there's no switch to join — the welcome snapshot's current scene is
      // all they need — so this is a no-op.
      if (state.phase !== "preparing") return NO_CHANGE(state);
      const expected = state.expected.includes(event.playerId)
        ? state.expected
        : [...state.expected, event.playerId];
      // Re-arm the (re)joining player: drop any stale `ready` they reported for
      // this switch before they dropped. A reconnecting player who was ready, then
      // disconnected and rejoined, is now rebuilding the scene from the fresh
      // prepare — so the room must re-await their ready. Without this the room
      // could commit while they're still loading, defeating 全員就緒. Idempotent:
      // a player who was never ready is unaffected.
      const ready = state.ready.filter((p) => p !== event.playerId);
      return {
        state: { ...state, expected, ready },
        broadcasts: [{ type: "prepareScene", scene: state.toScene, players: [event.playerId] }],
      };
    }

    case "playerReady": {
      if (state.phase !== "preparing") return NO_CHANGE(state);
      // Ignore readiness for a different (e.g. already-aborted) switch.
      if (event.scene !== state.toScene) return NO_CHANGE(state);
      if (!state.expected.includes(event.playerId)) return NO_CHANGE(state);
      if (state.ready.includes(event.playerId)) return NO_CHANGE(state);
      const ready = [...state.ready, event.playerId];
      if (allReady(state.expected, ready)) return commit(state.toScene);
      return { state: { ...state, ready }, broadcasts: [] };
    }

    case "playerCannotPrepare": {
      // A player can't load the incoming scene (e.g. it isn't in their catalog /
      // its assets are unavailable). They will NEVER report ready, so the room
      // would otherwise sit blocked until the deadline aborts it — wasting the
      // whole timeout window against the "<1s switch" goal. Abort the switch NOW
      // and keep everyone on the current scene together (the same disposition as a
      // timeout, just early). Guarded the same way as playerReady: only an
      // expected player, only for the in-flight target scene.
      if (state.phase !== "preparing") return NO_CHANGE(state);
      if (event.scene !== state.toScene) return NO_CHANGE(state);
      if (!state.expected.includes(event.playerId)) return NO_CHANGE(state);
      return {
        state: { phase: "idle", currentScene: state.currentScene },
        broadcasts: [{ type: "abortSwitch", scene: state.toScene, reason: "cannot_prepare" }],
      };
    }

    case "playerLeft": {
      if (state.phase !== "preparing") return NO_CHANGE(state);
      if (!state.expected.includes(event.playerId)) return NO_CHANGE(state);
      const expected = state.expected.filter((p) => p !== event.playerId);
      const ready = state.ready.filter((p) => p !== event.playerId);
      // The departing player may have been the last one blocking the switch.
      if (allReady(expected, ready)) return commit(state.toScene);
      return { state: { ...state, expected, ready }, broadcasts: [] };
    }

    case "tick": {
      if (state.phase !== "preparing") return NO_CHANGE(state);
      if (event.now < state.deadline) return NO_CHANGE(state);
      // Invariant: a fully-ready room always commits immediately, so reaching a
      // past-deadline tick means stragglers remain — abort and stay put.
      return {
        state: { phase: "idle", currentScene: state.currentScene },
        broadcasts: [
          { type: "abortSwitch", scene: state.toScene, reason: "timeout" },
        ],
      };
    }
  }
}

/** Stateful façade over `reduce` for ergonomic per-room server use. */
export class SceneSwitchCoordinator {
  private current: RoomState;

  constructor(currentScene: string) {
    this.current = initialRoomState(currentScene);
  }

  get state(): RoomState {
    return this.current;
  }

  dispatch(event: CoordinatorEvent): Broadcast[] {
    const { state, broadcasts } = reduce(this.current, event);
    this.current = state;
    return broadcasts;
  }
}
