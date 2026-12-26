import type { HarnessConfig } from '@qq-harness/contracts';

const commandCodeEndpoint = (value: string) => {
  try {
    const url = new URL(value);
    return url.origin === 'https://api.commandcode.ai' && !url.username && !url.password;
  } catch { return false; }
};

/** Reuse a known account locally; never expose model credentials in the operations settings API. */
export function commandCodeCredential(config: HarnessConfig): string {
  const explicit = config.operations.commandCodeKey.trim();
  if (explicit) return explicit;
  const providers = config.providers.filter(provider => commandCodeEndpoint(provider.baseUrl) && provider.apiKey.trim());
  const selected = providers.find(provider => provider.id === config.defaults.modelSelection.providerId);
  if (selected) return selected.apiKey.trim();
  const named = new Set(providers.filter(provider => /^(?:commandcode|commondcode|command-code)$/iu.test(provider.id))
    .map(provider => provider.apiKey.trim()));
  if (named.size === 1) return [...named][0]!;
  const keys = new Set(providers.map(provider => provider.apiKey.trim()));
  if (commandCodeEndpoint(config.model.baseUrl) && config.model.apiKey.trim()) keys.add(config.model.apiKey.trim());
  // Multiple unselected accounts must be chosen explicitly, rather than showing an arbitrary balance.
  return keys.size === 1 ? [...keys][0]! : '';
}
