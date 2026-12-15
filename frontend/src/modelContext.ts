type ProviderModelOption = { id: string; provider?: string; contextLength?: number };

export function selectModelOption<T extends ProviderModelOption>(options: T[], modelId: string, provider = ''): T | undefined {
  const id = modelId.trim();
  const providerId = provider.trim();
  const matches = options.filter((item) => item.id === id);
  if (providerId) return matches.find((item) => String(item.provider || '').trim() === providerId);
  const withContext = matches.filter((item) => Number.isFinite(Number(item.contextLength)) && Number(item.contextLength) > 0);
  return withContext.reduce<T | undefined>((smallest, item) => !smallest || Number(item.contextLength) < Number(smallest.contextLength) ? item : smallest, undefined)
    || matches[0];
}

export function resolvePreferredModelProvider(options: ProviderModelOption[], modelId: string, preferredProvider = ''): string {
  const preferred = preferredProvider.trim();
  const exact = selectModelOption(options, modelId, preferred);
  if (exact) return String(exact.provider || '').trim();
  if (preferred) return preferred;
  return String(selectModelOption(options, modelId)?.provider || '').trim();
}

type ProviderMessage = { model?: string; provider?: string };

export function latestMessageProviderForModel(messages: ProviderMessage[], modelId: string): string {
  const id = modelId.trim();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const provider = String(message?.provider || '').trim();
    if (provider && String(message?.model || '').trim() === id) return provider;
  }
  return '';
}
