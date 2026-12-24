/**
 * Model IDs for the scripted end-to-end test model (see scriptedAgent.ts). Kept free of imports
 * so the subagent model catalog can recognize them without an import cycle.
 */
export const SCRIPTED_MODEL_PREFIX = 'scripted';

export function scriptedModelsEnabled(): boolean {
  return process.env.IODINE_TEST_MODE === '1';
}

export function isScriptedModel(model: string): boolean {
  return scriptedModelsEnabled() && model.startsWith(SCRIPTED_MODEL_PREFIX);
}
