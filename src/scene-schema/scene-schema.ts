import { z } from "zod";

/**
 * Layer 1 declarative scene-script DSL — single source of truth.
 * Zod schemas below are authoritative; TypeScript types are inferred from them
 * so the runtime validator and compile-time types can never drift apart.
 * Implements the data contract behind FR-A3 (AI emits Layer 1 JSON) and
 * FR-S2 (server validates scene scripts before applying to authoritative state).
 */

/**
 * A finite number gate. `z.number()` rejects NaN but ACCEPTS ±Infinity, which
 * must never reach the engine (NaN/Infinity transforms corrupt the scene graph)
 * nor authoritative state. `.finite()` rejects both NaN and ±Infinity, so every
 * unbounded numeric field flows through this — the "未驗證內容不得上線" guarantee
 * extended to numeric edge cases.
 */
export const FiniteNumberSchema = z.number().finite();

/** A 3-component vector, used for position / rotation (Euler radians) / scale. */
export const Vec3Schema = z.tuple([
  FiniteNumberSchema,
  FiniteNumberSchema,
  FiniteNumberSchema,
]);

export const TransformSchema = z.object({
  position: Vec3Schema,
  rotation: Vec3Schema.optional(),
  scale: Vec3Schema.optional(),
});

/** Events that can fire a trigger on an entity. */
export const TriggerEventSchema = z.enum([
  "gaze",
  "select",
  "playerEnter",
  "proximity",
]);

/**
 * Whitelisted Layer 1 action types. Anything outside this set must be rejected
 * by the validator — Layer 1 is intentionally a small, safe, declarative subset
 * (no arbitrary code; that belongs to Layer 2's sandbox).
 */
export const ActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("playAnim"),
    target: z.string().min(1),
    clip: z.string().min(1),
    loop: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("loadScene"),
    sceneId: z.string().min(1),
  }),
  z.object({
    type: z.literal("playSound"),
    sound: z.string().min(1),
    volume: z.number().min(0).max(1).optional(),
  }),
  z.object({
    type: z.literal("setVisible"),
    target: z.string().min(1),
    visible: z.boolean(),
  }),
]);

export const TriggerSchema = z.object({
  on: TriggerEventSchema,
  /** Seconds the event must hold before firing (e.g. gaze dwell). */
  duration: FiniteNumberSchema.nonnegative().optional(),
  actions: z.array(ActionSchema).min(1),
});

export const EntitySchema = z.object({
  id: z.string().min(1),
  model: z.string().min(1),
  transform: TransformSchema,
  /**
   * Initial visibility when the scene loads. Omitted means visible — an entity
   * is shown unless it explicitly opts out, so a hidden entity (`false`) can be
   * revealed later by a `setVisible` trigger.
   */
  visible: z.boolean().optional(),
  triggers: z.array(TriggerSchema).optional(),
});

/** Optional per-scene asset budget (FR-AS*) — soft limits the editor can enforce. */
export const AssetBudgetSchema = z.object({
  maxTriangles: z.number().int().positive().optional(),
  maxTextureMB: FiniteNumberSchema.positive().optional(),
});

export const SceneSchema = z.object({
  version: z.literal(1),
  sceneId: z.string().min(1),
  entities: z.array(EntitySchema),
  assetBudget: AssetBudgetSchema.optional(),
});

export type Vec3 = z.infer<typeof Vec3Schema>;
export type Transform = z.infer<typeof TransformSchema>;
export type TriggerEvent = z.infer<typeof TriggerEventSchema>;
export type Action = z.infer<typeof ActionSchema>;
export type ActionType = Action["type"];
export type Trigger = z.infer<typeof TriggerSchema>;
export type Entity = z.infer<typeof EntitySchema>;
export type AssetBudget = z.infer<typeof AssetBudgetSchema>;
export type Scene = z.infer<typeof SceneSchema>;

/**
 * The action types Layer 1 permits — **derived from `ActionSchema`**, not
 * hand-listed. The discriminated union *is* the whitelist; reading each member's
 * `type` literal back out means a new action can never be added to the union yet
 * be silently absent here (or vice-versa), so this list cannot drift from the
 * schema it claims to mirror.
 */
export const ALLOWED_ACTION_TYPES: readonly ActionType[] = ActionSchema.options.map(
  (member) => member.shape.type.value,
);
