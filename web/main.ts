import { XRDevice, metaQuest3 } from "iwer";
import { SceneView } from "./scene-view.js";
import { BrowserRoomClient } from "./browser-room-client.js";
import { GlbMeshFactory, configureGlbDecoders } from "./glb-mesh-factory.js";
import { detectAssetCapabilities } from "./asset-capabilities.js";
import { GazeTracker } from "../src/interaction/gaze-tracker.js";
import { AssetLoader, createFetchAssetSource } from "../src/assets/asset-loader.js";
import { resolveSceneAssets, planPrefetch } from "../src/assets/asset-pipeline.js";
import type { AssetManifest } from "../src/assets/asset-pipeline.js";
import type { SceneCatalog } from "../src/client/room-client-logic.js";
import type { Scene, Vec3 } from "../src/scene-schema/scene-schema.js";

/**
 * Phase 0 front-end page: the first place the whole stack runs in a real browser.
 * It wires the REAL `BabylonSceneRuntime` (WebGL/WebXR) to the REAL room client
 * over a live socket, so a player interaction drives the authoritative
 * scene-switch handshake and the engine swaps worlds — the same path the headless
 * end-to-end test proves, now with pixels and an immersive session.
 *
 * IWER (Meta's WebXR emulation runtime) injects a Quest 3 so desktop Chromium
 * reports `immersive-vr` as supported. CRUCIALLY it is injected ONLY when the
 * browser has no native WebXR — see below.
 */

// --- WebXR emulation (desktop dev only) --------------------------------------
//
// IWER's `installRuntime()` UNCONDITIONALLY overwrites `navigator.xr` via
// Object.defineProperty — it does NOT check for a native runtime. So on a real
// Quest, injecting it would REPLACE the headset's genuine WebXR runtime with the
// emulator, and "Enter VR" would drop you into a fake simulated session — useless
// for real-device pixel / 72 FPS verification. Inject the emulator only when
// there's no native WebXR (desktop Chromium); a real headset's browser already
// exposes `navigator.xr`, so we leave it untouched and enter the real session.
// Escape hatches for A/B testing: `?emulate=1` forces the emulator on even on a
// headset, `?emulate=0` forces it off even on desktop.
const emulateParam = new URLSearchParams(location.search).get("emulate");
const shouldEmulate = emulateParam === "1" || (emulateParam !== "0" && !navigator.xr);
if (shouldEmulate) {
  new XRDevice(metaQuest3).installRuntime();
}

// --- Scene catalog: ids → Layer 1 content (Phase 0 stand-in for asset delivery)
//
// Each entity references a glb by model name; the GlbMeshFactory below fetches +
// parses those bytes and the runtime instantiates a real (coloured) glb mesh per
// entity, falling back to a grey placeholder box until the bytes arrive. The
// runtime honours the full transform either way, so position + rotation + scale
// turn each unit cube into a recognisable little room: a floor slab, framing
// pillars, a door. The door keeps id "door" in BOTH rooms so the single HUD
// "Select door" button toggles back and forth — selecting it is authoritative,
// so the server runs the all-ready handshake and every client commits together.
const roomOne: Scene = {
  version: 1,
  sceneId: "room-1",
  entities: [
    { id: "floor", model: "floor.glb", transform: { position: [0, -0.6, -1.5], scale: [6, 0.2, 6] } },
    { id: "pillar-left", model: "pillar.glb", transform: { position: [-1.8, 0.5, -2.5], scale: [0.3, 2.2, 0.3] } },
    { id: "pillar-right", model: "pillar.glb", transform: { position: [1.8, 0.5, -2.5], scale: [0.3, 2.2, 0.3] } },
    {
      id: "door",
      model: "door.glb",
      transform: { position: [0, 0.9, -3], scale: [1, 1.9, 0.15] },
      triggers: [{ on: "select", actions: [{ type: "loadScene", sceneId: "room-2" }] }],
    },
  ],
};
const roomTwo: Scene = {
  version: 1,
  sceneId: "room-2",
  entities: [
    { id: "floor", model: "floor.glb", transform: { position: [0, -0.6, -1.5], rotation: [0, 0.785, 0], scale: [5, 0.2, 5] } },
    { id: "pedestal", model: "pedestal.glb", transform: { position: [0, -0.1, -1.8], scale: [0.9, 0.5, 0.9] } },
    {
      // A textured wall mural — the KTX2/Basis (texture) counterpart to the relic's
      // Draco (geometry) compression. Its glb carries a base-color texture; on a
      // device with the `ktx2` capability the manifest's ktx2 variant (6% of raw)
      // is fetched and Babylon transcodes its KTX2/ETC1S texture on the GPU.
      id: "mural",
      model: "mural.glb",
      transform: { position: [1.7, 0.9, -2.6], rotation: [0, -0.5, 0], scale: [1.4, 1.4, 1] },
    },
    {
      // Gaze-dwell on the relic for 1s spins it and reveals the hidden rune —
      // both purely presentational, so they run locally (no server round-trip).
      id: "relic",
      model: "relic.glb",
      transform: { position: [0, 0.6, -1.8], rotation: [0, 0.6, 0.3], scale: [0.4, 0.4, 0.4] },
      triggers: [
        {
          on: "gaze",
          duration: 1,
          actions: [
            { type: "playAnim", target: "relic", clip: "spin", loop: true },
            { type: "setVisible", target: "rune", visible: true },
          ],
        },
      ],
    },
    {
      // Hidden until the relic is gazed at — proves the setVisible reveal path.
      id: "rune",
      model: "rune.glb",
      transform: { position: [0.7, 0.7, -1.8], rotation: [0, 0, 0.4], scale: [0.18, 0.18, 0.18] },
      visible: false,
    },
    {
      // A floating idol torus — the meshopt (geometry) counterpart to the relic's
      // Draco (geometry) compression: the OTHER interchangeable geometry codec. Its
      // glb carries EXT_meshopt_compression; on a device with the `meshopt`
      // capability (any with WebAssembly) the manifest's meshopt variant (~19% of
      // raw) is fetched and Babylon's glTF loader auto-decodes it. A torus, not a
      // sphere, so the two compressed geometries are visually unmistakable.
      id: "idol",
      model: "idol.glb",
      transform: { position: [-1.2, 1.0, -2.4], rotation: [1.2, 0.4, 0], scale: [0.8, 0.8, 0.8] },
    },
    {
      id: "door",
      model: "door.glb",
      transform: { position: [-2, 0.9, -2], rotation: [0, 1.2, 0], scale: [1, 1.9, 0.15] },
      triggers: [{ on: "select", actions: [{ type: "loadScene", sceneId: "room-1" }] }],
    },
  ],
};
const catalog: SceneCatalog = { "room-1": roomOne, "room-2": roomTwo };

// --- DOM ---------------------------------------------------------------------
const $ = (id: string): HTMLElement => {
  const el = document.getElementById(id);
  if (el === null) throw new Error(`missing #${id}`);
  return el;
};
const canvas = $("xr") as HTMLCanvasElement;
const statusEl = $("status");
const sceneEl = $("scene");
const fpsEl = $("fps");
const gazeEl = $("gaze");
const playerEl = $("player");
const missingEl = $("missing");
const capsEl = $("caps");
const roomEl = $("room");
const phaseEl = $("phase");
const hostEl = $("host");
const selectBtn = $("select") as HTMLButtonElement;
const startBtn = $("start") as HTMLButtonElement;
const vrBtn = $("vr") as HTMLButtonElement;
const roomInput = $("room-input") as HTMLInputElement;
const joinBtn = $("join") as HTMLButtonElement;

// --- Asset delivery: manifest → loader → glb factory -------------------------
//
// A Layer 1 scene only *references* models by name; the bytes live as static glb
// files (generated by `npm run gen:models` → web/models/*.glb, served by Vite at
// /models/*). The manifest is the id→url map the pure planner resolves against;
// AssetLoader fetches each model's bytes at most once; GlbMeshFactory parses those
// bytes into clonable templates. Its synchronous `factory()` is injected into the
// runtime: an entity whose model is parsed gets a real glb clone, one still
// downloading falls back to the runtime's grey placeholder box.
const manifest: AssetManifest = {
  "floor.glb": { url: "/models/floor.glb" },
  "pillar.glb": { url: "/models/pillar.glb" },
  "door.glb": { url: "/models/door.glb" },
  "pedestal.glb": { url: "/models/pedestal.glb" },
  // The relic is the one model big enough for Draco to genuinely win: the flat
  // `url`/`bytes` is the raw glb (170KB, universally loadable, no decoder), and
  // the draco variant (`requires: ["draco"]`, 19.9KB ≈ 12% of raw) is chosen by
  // `selectVariant` on any device whose detected capabilities include "draco".
  // The cubes carry no variants — they're tiny, so Draco would only bloat them.
  "relic.glb": {
    url: "/models/relic.glb",
    bytes: 170292,
    variants: [{ url: "/models/relic.draco.glb", requires: ["draco"], bytes: 19868 }],
  },
  "rune.glb": { url: "/models/rune.glb" },
  // The idol is the meshopt (geometry) counterpart to the relic's Draco — the OTHER
  // interchangeable geometry codec. The flat `url`/`bytes` is the raw glb (170KB,
  // universally loadable, no decoder), and the meshopt variant (`requires:
  // ["meshopt"]`, 32KB ≈ 19% of raw) is chosen by `selectVariant` on any device
  // whose capabilities include "meshopt" (WebAssembly present — its decoder is pure
  // WASM like Draco). It exercises the second geometry decoder path end-to-end.
  "idol.glb": {
    url: "/models/idol.glb",
    bytes: 170376,
    variants: [{ url: "/models/idol.meshopt.glb", requires: ["meshopt"], bytes: 32008 }],
  },
  // The mural is the texture-compression counterpart: the flat `url`/`bytes` is the
  // raw PNG-textured glb (643KB, universally loadable, no decoder), and the ktx2
  // variant (`requires: ["ktx2"]`, 39.6KB ≈ 6% of raw) supercompresses its texture
  // to KTX2/ETC1S — chosen by `selectVariant` on any device whose capabilities
  // include "ktx2" (WebAssembly + a GPU compressed-texture target).
  "mural.glb": {
    url: "/models/mural.glb",
    bytes: 643084,
    variants: [{ url: "/models/mural.ktx2.glb", requires: ["ktx2"], bytes: 39584 }],
  },
};
// Cap the byte cache so it can't grow without bound across many scene switches —
// the loader holds the downloaded glb ArrayBuffers (kept past parse so a re-skin
// can re-clone), and Quest 3 RAM is finite (real device measured ~3550MB free).
// 256MB is a conservative ceiling: it comfortably holds the current scene plus a
// few prefetched ones' compressed glb while leaving ample headroom, and the loader
// evicts the least-recently-used (stale earlier scenes) first, keeping the on-screen
// world warm. The placeholder demo glbs are tiny so this never actually trips here,
// but the ceiling is in place for real assets. Omit `maxBytes` to go unbounded.
const ASSET_CACHE_MAX_BYTES = 256 * 1024 * 1024;
const loader = new AssetLoader(createFetchAssetSource(), { maxBytes: ASSET_CACHE_MAX_BYTES });
// Point the glb runtime decoders at their files before any glb is parsed: Draco at
// the self-hosted /draco/* the gen script copied in (offline, version-matched with
// the installed Babylon), KTX2 + meshopt at Babylon's default CDN — both now
// genuinely exercised (the mural's ktx2 variant + the idol's meshopt variant). The
// offline encoders are `basisu` (KTX2) and `meshoptimizer` (meshopt); their runtime
// decoders are CDN-hosted for now, self-hostable later via @babylonjs/ktx2decoder /
// meshoptimizer's meshopt_decoder.js. meshopt needs no wiring here — the glTF loader
// auto-decodes EXT_meshopt_compression via MeshoptCompression.Default.
configureGlbDecoders();
const glb = new GlbMeshFactory(loader);

// --- Wire engine + room client ----------------------------------------------
const view = new SceneView(canvas, glb.factory());
// Detect which compressed-asset decoders THIS device can actually use (the pure-WASM
// geometry codecs Draco + meshopt when WebAssembly is present; KTX2/Basis additionally
// when the GPU exposes a compressed-texture family). The planner is handed these so it
// fetches the smallest variant the device can decode — the relic's draco encoding + the
// idol's meshopt encoding here — and the raw glb where it can't. Static for the session:
// the engine + browser don't change under us.
const capabilities = detectAssetCapabilities(view.engine);
capsEl.textContent = capabilities.length === 0 ? "none" : capabilities.join(", ");
// WS URL follows the PAGE's protocol, so an HTTPS deploy speaks `wss://` — a
// plain `ws://` from an HTTPS page is blocked as mixed-content (the very reason
// adb-reverse/localhost was needed for on-device VR; HTTPS removes that need).
//   - `?ws=wss://host/path` overrides explicitly (tunnels / custom deploys).
//   - On HTTPS we assume a reverse proxy puts the room server SAME-ORIGIN under
//     `/ws` (no cross-port, no second cert, no mixed-content).
//   - Plain-HTTP dev keeps the standalone dev WS port 8787 (Vite serves the page
//     on :5191, the room server runs separately on :8787).
function resolveWsUrl(): string {
  const override = new URLSearchParams(location.search).get("ws");
  if (override !== null && override !== "") return override;
  if (location.protocol === "https:") return `wss://${location.host}/ws`;
  return `ws://${location.hostname}:8787`;
}
const wsUrl = resolveWsUrl();
// The room to JOIN is chosen via `?room=` — open multiple tabs with the same value
// and they land in the same room (that's how you test multiplayer / multi-room
// locally). roomId is the room's IDENTITY, a DIFFERENT namespace from the scene ids
// ("room-1"/"room-2") the room switches between, so it defaults to "room-a" to avoid
// conflating the two. "Join room" just rewrites `?room=` and reloads — reconnecting
// rather than hot-swapping the socket keeps this Preview/MCP-smoke seam simple.
const roomId = new URLSearchParams(location.search).get("room")?.trim() || "room-a";
const playerId = "p-" + Math.random().toString(36).slice(2, 7);
playerEl.textContent = playerId;
roomInput.value = roomId;

const client = new BrowserRoomClient(wsUrl, roomId, playerId, view.runtime, catalog);

function render(): void {
  sceneEl.textContent = client.currentSceneId ?? "—";
  missingEl.textContent = client.missingScenes.length === 0 ? "none" : client.missingScenes.join(", ");
  roomEl.textContent = roomId;
  // Lobby phase + host drive the buttons: only the host may Start, and only while
  // the room is `waiting`; door selection (an authoritative switch) is refused until
  // the room is `active`, so disable it in the lobby rather than let the server
  // bounce it back as `switchRejected { reason: "room_not_started" }`.
  const phase = client.roomPhase;
  phaseEl.textContent = phase ?? "—";
  const host = client.roomHost;
  const amHost = host !== null && host === playerId;
  hostEl.textContent = host === null ? "—" : amHost ? `${host} (you)` : host;
  startBtn.disabled = !(phase === "waiting" && amHost);
  selectBtn.disabled = phase !== "active";
}

// Upgrade each declared entity's placeholder box to its freshly-parsed glb clone
// WITHOUT the collateral damage a full `loadScene` re-apply would cause. loadScene
// disposes every mesh and stops every animation, which would (a) WIPE entities other
// clients spawned via Layer 2 `spawn` (broadcast runtime entities aren't in the
// catalog scene), (b) STOP the locally-spinning relic, and (c) RE-HIDE the
// just-revealed rune (declared `visible:false`). Instead we re-spawn entities one by
// one — `spawn()` rebuilds a single mesh in place and leaves the rest of the world
// untouched — and SKIP any entity whose live runtime state has diverged from its
// declared state (a running animation, or a visibility that no longer matches the
// declaration), so a presentational effect already applied isn't clobbered by the
// glb upgrade.
//
// Residual (this is the browser seam ABOVE the XrSceneHost contract — Preview/MCP
// smoke only, no headless test): a diverged entity (a spinning relic / a revealed
// rune) keeps its placeholder box until the next clean rebuild, e.g. the next scene
// switch. Acceptable: prefetch usually parses the next scene's models well before it
// commits, so a fresh switch lands straight on glb, and the divergence window here
// is tiny.
function reskin(scene: Scene): void {
  for (const entity of scene.entities) {
    const live = view.runtime.getEntity(entity.id);
    // Built but diverged from its declaration → leave the live state alone.
    if (live !== undefined) {
      const declaredVisible = entity.visible ?? true;
      if (live.animations.length > 0 || live.visible !== declaredVisible) continue;
    }
    // Fresh, undiverged, or not-yet-built → (re)spawn so the box becomes a glb clone.
    view.runtime.spawn(entity);
  }
}

// Fetch + parse the committed scene's glb models, then re-skin its placeholder boxes
// into real glb clones; speculatively warm the next reachable scene's models so an
// authoritative switch lands on parsed geometry. `warmAll` is idempotent (a parsed
// template short-circuits), so re-entry from rapid scene flips is harmless.
async function warmCurrentScene(): Promise<void> {
  const sceneId = client.currentSceneId;
  if (sceneId === undefined) return;
  const scene = catalog[sceneId];
  if (scene === undefined) return;

  const { assets } = resolveSceneAssets(scene, manifest, capabilities);
  await glb.warmAll(assets, view.scene);

  // Re-skin only if still on the same committed scene (a switch may have landed
  // mid-parse); the guarded per-entity spawn now clones the fresh templates where it
  // previously drew boxes, without disturbing live presentational state.
  if (client.currentSceneId === sceneId) reskin(scene);

  // Prefetch next reachable scenes so a later switch renders glb immediately. Pass
  // the same capabilities so the warmed bytes match the variant the switch fetches.
  const { prefetch } = planPrefetch({ current: scene, catalog, manifest, capabilities });
  void glb.warmAll(prefetch, view.scene);
}

// Drive asset warming off committed-scene changes (the same signal that re-renders
// the HUD), so the first scene and every authoritative switch trigger a warm.
let assetScene = client.currentSceneId;
client.onUpdate = (): void => {
  render();
  // A `playerMoved` (or a welcome snapshot seeding remote poses) updates the
  // client's remotePlayers map — reflect it in the avatar markers (FR-X4). This
  // is event-driven (fires per applied server message), so no per-frame cost.
  view.syncRemoteAvatars(client.remotePlayers);
  if (client.currentSceneId !== assetScene) {
    assetScene = client.currentSceneId;
    void warmCurrentScene();
  }
};

// --- Live head-gaze → dwell → presentational triggers ------------------------
//
// Each frame the engine raycasts the active camera's forward ray to find what the
// gaze rests on; GazeTracker (the tested, headless brain) accumulates dwell time
// and emits a single `gaze` RuntimeEvent the instant the per-entity threshold is
// crossed. That event flows through the SAME client.interact path a click uses, so
// the relic's gaze trigger spins it and reveals the rune locally — no server hop,
// since both are presentational. Per-entity dwell thresholds are derived live from
// the currently committed scene's `gaze` triggers; entities without one get
// Infinity, so resting on the floor or a wall never fires anything.
const gaze = new GazeTracker((entityId: string): number => {
  const sceneId = client.currentSceneId;
  const scene = sceneId === undefined ? undefined : catalog[sceneId];
  const trigger = scene?.entities.find((e) => e.id === entityId)?.triggers?.find((t) => t.on === "gaze");
  return trigger === undefined ? Infinity : trigger.duration ?? 0;
});

// A gaze held across an authoritative scene switch must not carry stale dwell into
// the new world, so re-arm whenever the committed scene id changes.
let gazeScene = client.currentSceneId;
// Throttle the FPS readout to ~4 Hz so we're not writing DOM 72+ times a second.
// NOTE: this 2D HUD is only visible in the desktop/2D mirror — it does NOT render
// inside the headset during an immersive session. For the authoritative on-device
// 72 FPS check use OVR Metrics Tool / MQDH / `adb logcat -s VrApi` (see the manual
// verification steps); `engine.getFps()` still reflects the real XR frame rate, so
// remote-inspecting the Quest browser from desktop Chrome shows it live.
let fpsAccum = 0;
// Throttle the local head-pose report to ~10 Hz (FR-X4 玩家位置即時同步). The spec
// keeps high-frequency sync OFF the WS path (§3.2「粗粒度、不可 per-frame 高頻呼叫」;
// >20 Hz would ride a WebRTC DataChannel — LATER), so we sample a few times a second
// and only send when the pose actually moved past a small epsilon — the server's
// movePlayer no-ops an unchanged pose anyway, but skipping it here saves the WS frame.
let poseAccum = 0;
let lastSentPose: Vec3 | undefined;
const POSE_SEND_INTERVAL = 0.1; // seconds (~10 Hz)
const POSE_EPSILON = 0.01; // metres
function poseMovedSince(prev: Vec3 | undefined, next: Vec3): boolean {
  if (prev === undefined) return true;
  return (
    Math.abs(prev[0] - next[0]) > POSE_EPSILON ||
    Math.abs(prev[1] - next[1]) > POSE_EPSILON ||
    Math.abs(prev[2] - next[2]) > POSE_EPSILON
  );
}
view.scene.onBeforeRenderObservable.add(() => {
  if (client.currentSceneId !== gazeScene) {
    gazeScene = client.currentSceneId;
    gaze.reset();
  }
  const target = view.gazeTarget();
  gazeEl.textContent = target ?? "—";
  const dt = view.scene.getEngine().getDeltaTime() / 1000;
  fpsAccum += dt;
  if (fpsAccum >= 0.25) {
    fpsAccum = 0;
    fpsEl.textContent = `${Math.round(view.engine.getFps())}`;
  }
  // Report the local head pose, throttled + change-gated (see above). The server
  // re-broadcasts it as `playerMoved`, which every OTHER client renders as a remote
  // avatar; our own echo is ignored by the client logic (playerId === self).
  poseAccum += dt;
  if (poseAccum >= POSE_SEND_INTERVAL) {
    poseAccum = 0;
    const pose = view.cameraPosition();
    if (poseMovedSince(lastSentPose, pose)) {
      lastSentPose = pose;
      client.move(pose);
    }
  }
  for (const event of gaze.update(target, dt)) client.interact(event);
});

client.ready.then(
  () => {
    statusEl.textContent = "connected";
    statusEl.dataset["state"] = "ok";
    render();
  },
  (err: unknown) => {
    statusEl.textContent = `disconnected (${String(err)}) — is the room server reachable at ${wsUrl}?`;
    statusEl.dataset["state"] = "err";
  },
);

// Host leaves the lobby → the room goes `active` → the server broadcasts a
// `roomPhase` everyone adopts, which unlocks Select door for all members. The
// registry guards it (non-host / already-active is a no-op), so a stray click is
// harmless.
startBtn.addEventListener("click", () => {
  client.start();
});

// Pick a different room: rewrite `?room=` (preserving other params like `?ws=` /
// `?emulate=`) and reload, so a fresh client binds to the new room.
joinBtn.addEventListener("click", () => {
  const params = new URLSearchParams(location.search);
  params.set("room", roomInput.value.trim() || "room-a");
  location.search = params.toString();
});

// Player interaction: select the door. Its loadScene trigger is authoritative, so
// this becomes a requestSwitch — the server runs the all-ready handshake and every
// client (including this one) commits room-2 together. (Disabled until the room is
// active; see render().)
selectBtn.addEventListener("click", () => {
  client.interact({ type: "select", entityId: "door" });
});

// Enter immersive-vr (works on Quest, and here under IWER emulation).
view.xrSupported().then((ok) => {
  vrBtn.disabled = !ok;
  vrBtn.textContent = ok ? "Enter VR" : "VR unsupported";
});
vrBtn.addEventListener("click", () => {
  vrBtn.textContent = "entering…";
  view.enterXR().then(
    () => {
      vrBtn.textContent = "in VR";
    },
    (err: unknown) => {
      vrBtn.textContent = `VR failed: ${String(err)}`;
    },
  );
});

render();

// Expose for the in-browser smoke test to assert on.
(window as unknown as { __room: unknown }).__room = { client, view };
