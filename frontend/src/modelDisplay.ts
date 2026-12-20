export type ModelOption = { id: string; label: string; provider?: string; contextLength?: number };

const PROVIDER_LABELS: Record<string, string> = {
  'openai-codex': 'Codex',
  minimax: 'MiniMax',
  'minimax-cn': 'MiniMax',
  copilot: 'GitHub Copilot',
  openrouter: 'OpenRouter',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  xai: 'xAI',
  'google-gemini': 'Google Gemini',
  gemini: 'Google Gemini',
};

export function providerDisplayName(provider: string) {
  const id = provider.trim();
  if (!id) return '';
  return PROVIDER_LABELS[id] || id.replace(/^custom:/, '').split(/[-_]/).filter(Boolean).map((part) => part[0]?.toUpperCase() + part.slice(1)).join(' ');
}

export function currentModelDisplayOption(modelId: string, options: ModelOption[], apiProvider?: string): ModelOption {
  const id = modelId.trim();
  void options;
  void apiProvider;
  return { id, label: id };
}

function isMixtureOfAgentsOption(item: ModelOption) {
  return `${item.provider || ''} ${item.id} ${item.label}`.toLowerCase().replace(/[_-]+/g, ' ').includes('mixture of agents');
}

const modelOrderCache = new WeakMap<ModelOption[], Map<string, ModelOption[]>>();

/**
 * Stable ordering for the composer menu. The model inventory reference is
 * stable across chat remounts and session switches, so caching by it avoids
 * re-sorting thousands of options every time the chat view is rebuilt.
 */
export function orderedModelOptionsCached(
  models: ModelOption[],
  currentModel: string,
  currentProvider: string,
  extraOption?: ModelOption,
): ModelOption[] {
  const key = `${currentModel.trim()}\u0000${currentProvider.trim()}\u0000${extraOption ? `${modelOptionKey(extraOption)}\u0000${extraOption.label}` : ''}`;
  let byKey = modelOrderCache.get(models);
  if (!byKey) {
    byKey = new Map();
    modelOrderCache.set(models, byKey);
  }
  const cached = byKey.get(key);
  if (cached) return cached;
  const input = extraOption ? [extraOption, ...models] : models;
  const result = orderedModelOptions(input, currentModel, currentProvider);
  byKey.set(key, result);
  return result;
}

function modelOptionKey(item: ModelOption) {
  return `${String(item.provider || '').trim()}\u0000${item.id}`;
}

export function orderedModelOptions(options: ModelOption[], currentModel: string, currentProvider: string) {
  const currentId = currentModel.trim();
  const providerId = currentProvider.trim();
  const normalized = options.map((option) => option.id === currentId && providerId && !String(option.provider || '').trim() ? { ...option, provider: providerId } : option);
  const unique = new Map<string, ModelOption>();
  for (const option of normalized) unique.set(`${String(option.provider || '').trim()}\u0000${option.id}`, option);
  const decorated = Array.from(unique.values()).map((option) => ({
    option,
    current: option.id === currentId && (!providerId || !option.provider || option.provider === providerId),
    mixture: isMixtureOfAgentsOption(option),
    sameProvider: !!providerId && String(option.provider || '').trim() === providerId,
    key: `${String(option.provider || '').trim()} - ${option.id}`,
  }));
  return decorated.sort((a, b) => {
    if (a.current !== b.current) return a.current ? -1 : 1;
    const aMixture = !a.current && a.mixture;
    const bMixture = !b.current && b.mixture;
    if (aMixture !== bMixture) return aMixture ? 1 : -1;
    const aSameProvider = !a.current && a.sameProvider;
    const bSameProvider = !b.current && b.sameProvider;
    if (aSameProvider !== bSameProvider) return aSameProvider ? -1 : 1;
    return a.key.localeCompare(b.key, undefined, { numeric: true, sensitivity: 'base' });
  }).map((entry) => entry.option);
}

export function modelTriggerLabel(modelId: string, mobile: boolean) {
  const value = modelId.trim();
  if (!mobile) return value;
  const parts = value.split('/').map((part) => part.trim()).filter(Boolean);
  return parts[parts.length - 1] || value;
}

export function modelMenuLabel(item: ModelOption) {
  const provider = String(item.provider || '').trim();
  return provider ? `${providerDisplayName(provider)} - ${item.id}` : item.label;
}
