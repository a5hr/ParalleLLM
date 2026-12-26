import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { defaultModels } from '@/lib/models';

interface ModelConfig {
  id: string;
  name: string;
  provider: string;
  providerType: 'cloud' | 'local';
  enabled: boolean;
  isFree: boolean;
  contextWindow: number;
  maxOutput: number;
  pricing: { input: number; output: number } | null;
  baseUrl?: string;
  parameters: {
    temperature: number;
    maxTokens: number;
  };
}

interface LocalLLMEndpoint {
  id: string;
  name: string;
  baseUrl: string;
  status: 'connected' | 'disconnected' | 'checking';
  models: string[];
}

interface ModelState {
  models: ModelConfig[];
  selectedModelIds: string[];
  localEndpoints: LocalLLMEndpoint[];

  toggleModel: (modelId: string) => void;
  updateModelConfig: (modelId: string, config: Partial<ModelConfig>) => void;
  setSelectedModels: (ids: string[]) => void;
  addLocalEndpoint: (endpoint: Omit<LocalLLMEndpoint, 'status' | 'models'>) => void;
  removeLocalEndpoint: (id: string) => void;
  updateLocalEndpointStatus: (id: string, status: LocalLLMEndpoint['status'], models?: string[]) => void;
  addLocalModels: (provider: string, modelIds: string[], baseUrl: string) => void;
  removeLocalModels: (provider: string) => void;
}

export const MAX_SELECTED_MODELS = 10;

const initialModels: ModelConfig[] = defaultModels.map((m) => ({
  id: m.id,
  name: m.name,
  provider: m.provider,
  providerType: m.providerType,
  enabled: true,
  isFree: m.isFree,
  contextWindow: m.maxTokens,
  maxOutput: m.maxOutput,
  pricing: m.pricing,
  parameters: {
    temperature: 0.7,
    maxTokens: m.maxOutput,
  },
}));

export const useModelStore = create<ModelState>()(
  persist(
    (set) => ({
      models: initialModels,
      selectedModelIds: [],
      localEndpoints: [],

      toggleModel: (modelId) =>
        set((state) => {
          const isSelected = state.selectedModelIds.includes(modelId);
          if (!isSelected && state.selectedModelIds.length >= MAX_SELECTED_MODELS) {
            return state; // At limit — ignore
          }
          return {
            selectedModelIds: isSelected
              ? state.selectedModelIds.filter((id) => id !== modelId)
              : [...state.selectedModelIds, modelId],
          };
        }),

      updateModelConfig: (modelId, config) =>
        set((state) => ({
          models: state.models.map((m) =>
            m.id === modelId ? { ...m, ...config } : m
          ),
        })),

      setSelectedModels: (ids) => set({ selectedModelIds: ids }),

      addLocalEndpoint: (endpoint) =>
        set((state) => ({
          localEndpoints: [
            ...state.localEndpoints,
            { ...endpoint, status: 'disconnected' as const, models: [] },
          ],
        })),

      removeLocalEndpoint: (id) =>
        set((state) => ({
          localEndpoints: state.localEndpoints.filter((e) => e.id !== id),
        })),

      updateLocalEndpointStatus: (id, status, models) =>
        set((state) => ({
          localEndpoints: state.localEndpoints.map((e) =>
            e.id === id ? { ...e, status, models: models ?? e.models } : e
          ),
        })),

      addLocalModels: (provider, modelIds, baseUrl) =>
        set((state) => {
          const existing = new Set(state.models.map((m) => m.id));
          const newModels: ModelConfig[] = modelIds
            .filter((id) => !existing.has(`${provider}/${id}`))
            .map((id) => ({
              id: `${provider}/${id}`,
              name: id,
              provider,
              providerType: 'local' as const,
              enabled: true,
              isFree: true,
              contextWindow: 4096,
              maxOutput: 4096,
              pricing: null,
              baseUrl,
              parameters: { temperature: 0.7, maxTokens: 4096 },
            }));
          return { models: [...state.models, ...newModels] };
        }),

      removeLocalModels: (provider) =>
        set((state) => ({
          models: state.models.filter((m) => m.provider !== provider),
          selectedModelIds: state.selectedModelIds.filter(
            (id) => !id.startsWith(`${provider}/`)
          ),
        })),
    }),
    {
      name: 'parallellm-models',
      version: 11,
      partialize: (state) => ({
        models: state.models,
        selectedModelIds: state.selectedModelIds,
        localEndpoints: state.localEndpoints,
      }),
      migrate: migrateModelState,
    }
  )
);

/** Models replaced in v10 -> their successor in the same lineup slot */
const V10_SUCCESSORS: Record<string, string> = {
  'gpt-6-astra': 'gpt-6.3-astra',
  'gpt-6.1-sol': 'gpt-6.2-sol',
  'claude-opus-5-5': 'claude-opus-5-6',
  'claude-sonnet-5-5': 'claude-sonnet-5-6',
  'gemini-3.1-pro-preview': 'gemini-4-neon',
  'gemini-3.8-flash': 'gemini-helium',
};

/** Exported for testing — zustand persist calls this on hydration */
export function migrateModelState(persisted: unknown, version: number): Record<string, unknown> {
  const state = persisted as Record<string, unknown>;
  const defaultMap = new Map(defaultModels.map((m) => [m.id, m]));
  let models = state.models as ModelConfig[] | undefined;

  if (version < 2 && models) {
    // Backfill maxOutput and pricing from defaultModels
    models = models.map((m) => {
      const def = defaultMap.get(m.id);
      return {
        ...m,
        maxOutput: m.maxOutput ?? def?.maxOutput ?? 4096,
        pricing: m.pricing !== undefined ? m.pricing : (def?.pricing ?? null),
      };
    });
  }

  if (version < 3 && models) {
    // Migrate providerType: 'free' -> 'cloud'
    models = models.map((m) => ({
      ...m,
      providerType: (m.providerType === ('free' as string) ? 'cloud' : m.providerType) as ModelConfig['providerType'],
    }));
  }

  if (version < 4 && models) {
    // Cap parameters.maxTokens to maxOutput (was incorrectly using context window)
    models = models.map((m) => {
      const def = defaultMap.get(m.id);
      const maxOutput = m.maxOutput ?? def?.maxOutput ?? 4096;
      return {
        ...m,
        parameters: {
          ...m.parameters,
          maxTokens: Math.min(m.parameters.maxTokens, maxOutput),
        },
      };
    });
  }

  if (version < 5) {
    // Replace removed OpenRouter models and fix maxOutput values
    const modelReplacements: Record<string, string> = {
      'deepseek/deepseek-chat-v3-0324:free': 'deepseek/deepseek-r1-0528:free',
      'deepseek/deepseek-r1-zero:free': 'deepseek/deepseek-r1-0528:free',
    };

    let selectedIds = state.selectedModelIds as string[] | undefined;
    if (selectedIds) {
      selectedIds = selectedIds.filter((id) => !modelReplacements[id]);
      state.selectedModelIds = selectedIds;
    }

    if (models) {
      // Remove old models that no longer exist, add replacements from defaults
      const removedIds = new Set(Object.keys(modelReplacements));
      models = models.filter((m) => !removedIds.has(m.id));
      // Sync maxOutput from defaults for all models
      models = models.map((m) => {
        const def = defaultMap.get(m.id);
        if (!def) return m;
        return {
          ...m,
          maxOutput: def.maxOutput,
          parameters: {
            ...m.parameters,
            maxTokens: Math.min(m.parameters.maxTokens, def.maxOutput),
          },
        };
      });
      // Add new default models not yet in the list
      const existingIds = new Set(models.map((m) => m.id));
      for (const def of defaultModels) {
        if (!existingIds.has(def.id)) {
          models.push({
            id: def.id,
            name: def.name,
            provider: def.provider,
            providerType: def.providerType,
            enabled: true,
            isFree: def.isFree,
            contextWindow: def.maxTokens,
            maxOutput: def.maxOutput,
            pricing: def.pricing,
            parameters: { temperature: 0.7, maxTokens: def.maxOutput },
          });
        }
      }
    }
  }

  if (version < 6) {
    // Re-run model cleanup for users who were already at v5 before
    // deepseek-chat-v3-0324:free and deepseek-r1-zero:free were removed
    const staleModelIds = new Set([
      'deepseek/deepseek-chat-v3-0324:free',
      'deepseek/deepseek-r1-zero:free',
    ]);

    let selectedIds = state.selectedModelIds as string[] | undefined;
    if (selectedIds) {
      selectedIds = selectedIds.filter((id) => !staleModelIds.has(id));
      state.selectedModelIds = selectedIds;
    }

    if (models) {
      models = models.filter((m) => !staleModelIds.has(m.id));
      // Sync maxOutput and cap maxTokens from defaults
      models = models.map((m) => {
        const def = defaultMap.get(m.id);
        if (!def) return m;
        return {
          ...m,
          maxOutput: def.maxOutput,
          parameters: {
            ...m.parameters,
            maxTokens: Math.min(m.parameters.maxTokens, def.maxOutput),
          },
        };
      });
      // Add any missing default models
      const existingIds = new Set(models.map((m) => m.id));
      for (const def of defaultModels) {
        if (!existingIds.has(def.id)) {
          models.push({
            id: def.id,
            name: def.name,
            provider: def.provider,
            providerType: def.providerType,
            enabled: true,
            isFree: def.isFree,
            contextWindow: def.maxTokens,
            maxOutput: def.maxOutput,
            pricing: def.pricing,
            parameters: { temperature: 0.7, maxTokens: def.maxOutput },
          });
        }
      }
    }
  }

  if (version < 7) {
    // Add contextWindow property to all models
    if (models) {
      models = models.map((m) => {
        const def = defaultMap.get(m.id);
        const existing = (m as unknown as Record<string, unknown>).contextWindow as number | undefined;
        return {
          ...m,
          contextWindow: existing ?? def?.maxTokens ?? 4096,
        };
      });
    }
  }

  if (version < 8) {
    // The default lineup was replaced (Claude 5 / GPT-6 / Gemini 3.x etc.).
    // Drop cloud models that are no longer defaults and add the new ones.
    // Local/custom models are user-defined and kept.
    if (models) {
      models = models.filter((m) => m.providerType !== 'cloud' || defaultMap.has(m.id));
      const existingIds = new Set(models.map((m) => m.id));
      for (const def of defaultModels) {
        if (!existingIds.has(def.id)) {
          models.push({
            id: def.id,
            name: def.name,
            provider: def.provider,
            providerType: def.providerType,
            enabled: true,
            isFree: def.isFree,
            contextWindow: def.maxTokens,
            maxOutput: def.maxOutput,
            pricing: def.pricing,
            parameters: { temperature: 0.7, maxTokens: def.maxOutput },
          });
        }
      }
      const keptIds = new Set(models.map((m) => m.id));
      const selectedIds = state.selectedModelIds as string[] | undefined;
      if (selectedIds) {
        state.selectedModelIds = selectedIds.filter((id) => keptIds.has(id));
      }
    }
  }

  if (version < 9) {
    // v8 kept models whose limits/pricing changed with the new lineup (e.g. Groq maxOutput)
    // without refreshing them. Sync name/limits/pricing from defaults; keep the user's
    // maxTokens unless it exceeds the new maxOutput.
    if (models) {
      models = models.map((m) => {
        const def = defaultMap.get(m.id);
        if (!def || m.providerType !== 'cloud') return m;
        return {
          ...m,
          name: def.name,
          isFree: def.isFree,
          pricing: def.pricing,
          contextWindow: def.maxTokens,
          maxOutput: def.maxOutput,
          parameters: {
            ...m.parameters,
            maxTokens: Math.min(m.parameters.maxTokens, def.maxOutput),
          },
        };
      });
    }
  }

  if (version < 10) {
    // Lineup refresh (GPT-6.3 / Claude 5.6 / Gemini 4 etc.). Same approach as v8 + v9:
    // drop cloud models that are no longer defaults, sync the kept ones, add the new ones.
    // Local/custom models are user-defined and kept as is.
    if (models) {
      models = models
        .filter((m) => m.providerType !== 'cloud' || defaultMap.has(m.id))
        .map((m) => {
          const def = defaultMap.get(m.id);
          if (!def || m.providerType !== 'cloud') return m;
          return {
            ...m,
            name: def.name,
            isFree: def.isFree,
            pricing: def.pricing,
            contextWindow: def.maxTokens,
            maxOutput: def.maxOutput,
            parameters: {
              ...m.parameters,
              maxTokens: Math.min(m.parameters.maxTokens, def.maxOutput),
            },
          };
        });
      const existingIds = new Set(models.map((m) => m.id));
      for (const def of defaultModels) {
        if (!existingIds.has(def.id)) {
          models.push({
            id: def.id,
            name: def.name,
            provider: def.provider,
            providerType: def.providerType,
            enabled: true,
            isFree: def.isFree,
            contextWindow: def.maxTokens,
            maxOutput: def.maxOutput,
            pricing: def.pricing,
            parameters: { temperature: 0.7, maxTokens: def.maxOutput },
          });
        }
      }
      const keptIds = new Set(models.map((m) => m.id));
      const selectedIds = state.selectedModelIds as string[] | undefined;
      if (selectedIds) {
        // Carry the selection over to the successor; the Set removes duplicates
        const carried = selectedIds.map((id) => (keptIds.has(id) ? id : (V10_SUCCESSORS[id] ?? id)));
        state.selectedModelIds = [...new Set(carried)].filter((id) => keptIds.has(id));
      }
    }
  }

  if (version < 11) {
    // The trial (Open Weights) models were withdrawn because their backend is not configured.
    if (models) {
      const isTrial = (m: { provider: string }) => m.provider === 'trial';
      const trialIds = new Set(models.filter(isTrial).map((m) => m.id));
      models = models.filter((m) => !isTrial(m));
      const selectedIds = state.selectedModelIds as string[] | undefined;
      if (selectedIds) {
        state.selectedModelIds = selectedIds.filter((id) => !trialIds.has(id));
      }
    }
  }

  return { ...state, models };
}
