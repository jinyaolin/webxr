import { describe, it, expect, beforeAll } from "vitest";
import { XRDevice, metaQuest3 } from "iwer";
import { SceneView } from "./scene-view.js";
import type { Scene } from "../src/scene-schema/scene-schema.js";

/**
 * T3 (WebXR session) CI gate — the headless automation of the manual Preview/MCP
 * smoke. IWER injects a Quest 3 into `navigator.xr`, so a real (SwiftShader)
 * Chromium can report `immersive-vr` supported and Babylon can run the full
 * `createDefaultXRExperienceAsync` → `enterXRAsync` lifecycle that `NullEngine`
 * cannot. This pins the on-device half of the `XrSceneHost` seam end to end
 * without a headset, inside `npm run verify`.
 *
 * The authoritative scene-switch round trip over a real socket is already covered
 * headlessly by the `src/client` `ws` e2e test, so this file deliberately does not
 * re-test it. It focuses on what only a real browser can prove: a live WebGL
 * engine (not `NullEngine`) building meshes and entering an immersive session.
 */

const roomOne: Scene = {
  version: 1,
  sceneId: "room-1",
  entities: [{ id: "door", model: "door.glb", transform: { position: [0, 1, -2] } }],
};
const roomTwo: Scene = {
  version: 1,
  sceneId: "room-2",
  entities: [{ id: "box", model: "box.glb", transform: { position: [0, 0, 0] } }],
};

beforeAll(() => {
  // One emulated headset for the whole file; installRuntime patches navigator.xr.
  new XRDevice(metaQuest3).installRuntime();
});

function makeCanvas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 240;
  document.body.appendChild(canvas);
  return canvas;
}

describe("WebXR session (IWER + real WebGL)", () => {
  it("runs on a canvas-backed WebGL engine, not the headless NullEngine tier", () => {
    const view = new SceneView(makeCanvas());
    try {
      expect(view.engine.getClassName()).not.toBe("NullEngine");
      expect(view.engine.getRenderingCanvas()).not.toBeNull();
      expect(view.engine.webGLVersion).toBeGreaterThanOrEqual(1);
    } finally {
      view.dispose();
    }
  });

  it("builds meshes for a loaded scene and swaps them on scene change", () => {
    const view = new SceneView(makeCanvas());
    try {
      view.runtime.loadScene(roomOne);
      expect(view.runtime.hasMesh("door")).toBe(true);
      expect(view.runtime.hasMesh("box")).toBe(false);

      // Swapping worlds disposes the old meshes and builds the new ones, all
      // inside the injected scene the page owns — the on-device engine seam.
      view.runtime.loadScene(roomTwo);
      expect(view.runtime.hasMesh("door")).toBe(false);
      expect(view.runtime.hasMesh("box")).toBe(true);
    } finally {
      view.dispose();
    }
  });

  it("reports immersive-vr supported and enters then exits an immersive session", async () => {
    const view = new SceneView(makeCanvas());
    try {
      expect(await view.xrSupported()).toBe(true);

      // Keep the gate hermetic: don't stream controller/hand meshes from the CDN.
      await view.enterXR({
        disableHandTracking: true,
        disableNearInteraction: true,
        inputOptions: { doNotLoadControllerMeshes: true },
      });
      expect(view.inImmersiveSession).toBe(true);
      expect(view.scene.activeCamera?.getClassName()).toBe("WebXRCamera");

      // Exiting ends the session — the full lifecycle NullEngine can never reach.
      await view.exitXR();
      expect(view.inImmersiveSession).toBe(false);
    } finally {
      await view.exitXR();
      view.dispose();
    }
  });
});
