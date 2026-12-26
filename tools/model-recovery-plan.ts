import { createHash } from 'node:crypto';
import { configSchema } from '@qq-harness/contracts';

/** Preserve configured chains and explicit opt-outs; only repair self/alias duplicates on request. */
export function modelRecoveryPlan(
  input: unknown,
  providerId: string,
  model: string,
  replaceDuplicates = false,
) {
  const config = configSchema.parse(input),
    next = structuredClone(input) as Record<string, any>;
  const provider = config.providers.find((p) => p.id === providerId);
  if (!provider?.apiKey) throw Error('备用渠道不存在或没有配置凭据');
  if (provider.models.length && !provider.models.includes(model)) throw Error('模型不在该渠道已配置的目录中');
  const requested = { providerId, model };
  const identity = (choice: { providerId?: string; model?: string }) => {
    const id = choice.providerId || config.defaults.modelSelection.providerId;
    const p = id ? config.providers.find((p) => p.id === id) : undefined;
    if (id && !p) throw Error('模型渠道不存在');
    const api = { ...config.model, ...(p ? { baseUrl: p.baseUrl, apiKey: p.apiKey } : {}) };
    const url = new URL(api.baseUrl);
    if (!url.pathname.replace(/\/$/, '').endsWith('/chat/completions'))
      url.pathname = url.pathname.replace(/\/$/, '') + '/chat/completions';
    return createHash('sha256')
      .update(
        url.origin +
          url.pathname +
          '\0' +
          api.apiKey +
          '\0' +
          (choice.model || config.defaults.modelSelection.model || config.model.model),
      )
      .digest('hex');
  };
  const primary = config.defaults.modelSelection;
  if (identity(requested) === identity(primary)) throw Error('备用与主模型相同，不能形成独立后备');
  if (primary.fallbacks.length && !replaceDuplicates)
    throw Error('已有默认备用链；修复重复项须显式指定 --replace-duplicates');
  let duplicatesRemoved = 0,
    inheritingProfiles = 0,
    repairedExplicitChains = 0;
  const repair = (
    head: { providerId?: string; model?: string },
    chain: { providerId: string; model: string }[],
  ) => {
    const seen = new Set([identity(head)]),
      result: typeof chain = [];
    for (const candidate of chain) {
      const key = identity(candidate);
      if (seen.has(key)) {
        duplicatesRemoved++;
        continue;
      }
      seen.add(key);
      result.push(candidate);
    }
    if (!seen.has(identity(requested))) result.push(requested);
    if (!result.length) throw Error('所选备用与该会话主模型相同，无法形成独立后备');
    return result;
  };
  next.defaults ??= {};
  next.defaults.modelSelection = {
    ...next.defaults.modelSelection,
    fallbackMode: 'override',
    fallbacks: repair(primary, primary.fallbacks),
  };
  for (const profile of Object.values(next.profiles ?? {}) as Record<string, any>[]) {
    const selection = profile.modelSelection ?? {};
    if (
      selection.fallbackMode === 'inherit' ||
      (!selection.fallbacks?.length && selection.fallbackMode !== 'override')
    ) {
      profile.modelSelection = { ...selection, fallbackMode: 'inherit', fallbacks: [] };
      inheritingProfiles++;
    } else if (replaceDuplicates && selection.fallbacks?.length) {
      profile.modelSelection = {
        ...selection,
        fallbacks: repair(
          { providerId: selection.providerId || primary.providerId, model: selection.model || primary.model },
          selection.fallbacks,
        ),
      };
      repairedExplicitChains++;
    }
    const memory = profile.memoryModel;
    if (replaceDuplicates && memory?.fallbackMode === 'override' && memory.fallbacks?.length) {
      profile.memoryModel = {
        ...memory,
        fallbacks: repair(
          {
            providerId: memory.providerId || selection.providerId || primary.providerId,
            model: memory.model || selection.model || primary.model,
          },
          memory.fallbacks,
        ),
      };
      repairedExplicitChains++;
    }
  }
  const memory = next.defaults.memoryModel;
  if (replaceDuplicates && memory?.fallbackMode === 'override' && memory.fallbacks?.length) {
    next.defaults.memoryModel = {
      ...memory,
      fallbacks: repair(
        { providerId: memory.providerId || primary.providerId, model: memory.model || primary.model },
        memory.fallbacks,
      ),
    };
    repairedExplicitChains++;
  }
  configSchema.parse(next);
  return {
    config: next,
    summary: { providerId, model, duplicatesRemoved, inheritingProfiles, repairedExplicitChains },
  };
}
