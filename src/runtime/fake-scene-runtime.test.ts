import { FakeSceneRuntime } from "./fake-scene-runtime.js";
import { runSceneHostContract } from "./scene-host-contract.js";

// The in-memory reference host must satisfy the same XrSceneHost contract the
// Babylon NullEngine adapter does — see scene-host-contract.ts.
runSceneHostContract("FakeSceneRuntime", () => new FakeSceneRuntime());
