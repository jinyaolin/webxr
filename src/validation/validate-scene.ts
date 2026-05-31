import { SceneSchema, type Scene } from "../scene-schema/scene-schema.js";

/**
 * Validates a Layer 1 scene script before it is applied to authoritative state.
 * Implements FR-A3 / FR-S2: the server must reject any AI- or client-supplied
 * scene that is structurally malformed OR semantically inconsistent.
 *
 * Two layers of checking:
 *   1. Structural — Zod schema (shape, types, action-type whitelist).
 *   2. Semantic — cross-field invariants Zod can't express:
 *        - entity ids are unique
 *        - every action target references an existing entity
 */

export type ValidationCode =
  | "schema"
  | "duplicate_entity_id"
  | "unknown_reference";

export interface ValidationIssue {
  /** Dotted path to the offending value, e.g. "entities.1.triggers.0.actions.2.target". */
  path: string;
  code: ValidationCode;
  message: string;
}

export type ValidationResult =
  | { ok: true; scene: Scene }
  | { ok: false; issues: ValidationIssue[] };

export function validateSceneScript(input: unknown): ValidationResult {
  const parsed = SceneSchema.safeParse(input);
  if (!parsed.success) {
    const issues: ValidationIssue[] = parsed.error.issues.map((issue) => ({
      path: issue.path.join("."),
      code: "schema",
      message: issue.message,
    }));
    return { ok: false, issues };
  }

  const scene = parsed.data;
  const issues: ValidationIssue[] = [];
  const seenIds = new Set<string>();

  for (const [entityIndex, entity] of scene.entities.entries()) {
    if (seenIds.has(entity.id)) {
      issues.push({
        path: `entities.${entityIndex}.id`,
        code: "duplicate_entity_id",
        message: `Duplicate entity id "${entity.id}".`,
      });
    } else {
      seenIds.add(entity.id);
    }
  }

  for (const [entityIndex, entity] of scene.entities.entries()) {
    const triggers = entity.triggers ?? [];
    for (const [triggerIndex, trigger] of triggers.entries()) {
      for (const [actionIndex, action] of trigger.actions.entries()) {
        const target =
          action.type === "playAnim" || action.type === "setVisible"
            ? action.target
            : undefined;
        if (target !== undefined && !seenIds.has(target)) {
          issues.push({
            path: `entities.${entityIndex}.triggers.${triggerIndex}.actions.${actionIndex}.target`,
            code: "unknown_reference",
            message: `Action references unknown entity "${target}".`,
          });
        }
      }
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }
  return { ok: true, scene };
}
