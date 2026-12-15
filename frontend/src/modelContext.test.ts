import { describe, expect, test } from 'bun:test';
import { latestMessageProviderForModel, resolvePreferredModelProvider, selectModelOption } from './modelContext';

describe('session model selection', () => {
  test('keeps a known API session provider when a stale catalog only has another provider', () => {
    const options = [{ id: 'gpt-5.6-sol', provider: 'openrouter' }];
    expect(resolvePreferredModelProvider(options, 'gpt-5.6-sol', 'openai-codex')).toBe('openai-codex');
    expect(resolvePreferredModelProvider(options, 'gpt-5.6-sol')).toBe('openrouter');
  });

  test('uses the latest API message provider as a session fallback for the same model', () => {
    const messages = [
      { model: 'gpt-5.6-sol', provider: 'openrouter' },
      { model: 'other-model', provider: 'custom:local' },
      { model: 'gpt-5.6-sol', provider: 'openai-codex' },
    ];
    expect(latestMessageProviderForModel(messages, 'gpt-5.6-sol')).toBe('openai-codex');
    expect(latestMessageProviderForModel(messages, 'missing-model')).toBe('');
  });

  test('chooses the smallest catalog context across providers when provider is absent', () => {
    const options = [
      { id: 'gpt-5.6-sol', provider: 'openrouter', contextLength: 1_047_576 },
      { id: 'gpt-5.6-sol', provider: 'openai-codex', contextLength: 272_000 },
    ];
    expect(selectModelOption(options, 'gpt-5.6-sol')?.provider).toBe('openai-codex');
    expect(selectModelOption(options, 'gpt-5.6-sol', 'openrouter')?.provider).toBe('openrouter');
    expect(resolvePreferredModelProvider(options, 'gpt-5.6-sol')).toBe('openai-codex');
  });
});
