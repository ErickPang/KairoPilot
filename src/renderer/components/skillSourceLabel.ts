import type { SkillsRegistrySourceType } from '../../shared/contracts';
import type { useTranslation } from '../hooks/useTranslation';

export function getSkillSourceTypeLabel(
  sourceType: SkillsRegistrySourceType | undefined,
  t: (key: Parameters<ReturnType<typeof useTranslation>['t']>[0], params?: Record<string, string | number>) => string
) {
  if (!sourceType) {
    return '';
  }

  return sourceType === 'claude_marketplace'
    ? t('skills.sourceType.claudeMarketplace')
    : t('skills.sourceType.manifest');
}
