/**
 * Node/box stand-in for upstream applications/lumo/src/app/services/modelsStore.ts
 * (only `getMaxContextLengthForModelId` is read by llm/modelContextLimits.ts;
 * `setModels` is the test hook contextLimits.test.ts uses).
 *
 * The box has no React store: the live Proton model table lives in
 * src/api/model-windows.ts (GET ai/v1/models), with MODELS.CONTEXT_WINDOW as
 * the fallback for the models the box itself advertises. Unknown ids return
 * undefined — same as upstream before metadata loads — so the upstream
 * "falls back to DEFAULT_CONTEXT_LIMITS" contract holds. Once setModels() has
 * been called (tests), its list is authoritative, including an empty one.
 */
import { MODELS } from '../../../../src/app/const.js';
import { contextWindowFor } from '../../../../src/api/model-windows.js';

type ModelLike = {
    id?: string;
    max_context_length?: number;
    context_length?: number;
};

/** Advertised tier ids (resolveChatModel outputs). */
const BOX_MODEL_IDS = new Set([
    'lumo-lite',
    'lumo-max',
    'apertus-15',
    'lumo-preview',
]);

let overrideModels: ModelLike[] | null = null;

export function setModels(models: ModelLike[]): void {
    overrideModels = models;
}

export function getMaxContextLengthForModelId(modelId: string): number | undefined {
    if (overrideModels !== null) {
        const match = overrideModels.find((m) => m.id === modelId);
        return match ? (match.max_context_length ?? match.context_length) : undefined;
    }
    if (!BOX_MODEL_IDS.has(modelId)) return undefined;
    return contextWindowFor(modelId, MODELS.CONTEXT_WINDOW);
}
