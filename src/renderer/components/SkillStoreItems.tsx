import { useState } from 'react';
import type { SkillStoreEntry, SkillSummary } from '../../shared/contracts';
import { useTranslation } from '../hooks/useTranslation';
import { CapabilityListItem } from './CapabilityListItem';
import { IconChevronDown, IconSkill, IconTrash, IconCheck } from './Icons';
import { WorkbenchDialog } from './WorkbenchDialog';
import { getSkillSourceTypeLabel } from './skillSourceLabel';

export function SkillItem({
  skill,
  scope,
  uninstalling,
  onUninstall,
  onRollback
}: {
  skill: SkillSummary;
  scope: string;
  uninstalling: boolean;
  onUninstall: (skill: SkillSummary, scope: string) => void;
  onRollback: (skill: SkillSummary, scope: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { t } = useTranslation();
  const sourceLabel = skill.source === 'public' ? t('skills.publicTag') : t('workbench.workbenchScope');

  return <>
    <CapabilityListItem id={skill.id} kind="skill" name={skill.name} description={skill.description} icon={<IconSkill size={23}/>} status={<IconCheck size={20}/>} statusLabel={t('skills.installed')} label={t('skills.showContent')} onOpen={()=>setExpanded(true)}/>
    {expanded && <WorkbenchDialog title={skill.name} kind="skill-details" onClose={()=>setExpanded(false)} actions={<>
      {skill.rollbackAvailable && <button type="button" className="btn btn-secondary" onClick={()=>onRollback(skill,scope)}>{t('skills.rollback')}</button>}
      {skill.removable && <button type="button" className="btn btn-secondary btn-danger" disabled={uninstalling} onClick={()=>{setExpanded(false);onUninstall(skill,scope);}}><IconTrash size={14}/>{uninstalling?t('skills.uninstalling'):t('skills.uninstall')}</button>}
      <button type="button" className="btn btn-primary" onClick={()=>setExpanded(false)}>{t('common.close')}</button>
    </>}>
      <div className="capability-detail-meta"><span>{sourceLabel}</span><code>{skill.id}</code>{skill.version&&<span>{t('skills.versionLabel',{version:skill.version})}</span>}</div>
      <p className="skill-card-detail-description">{skill.description}</p>
      <div className="skill-card-chips"><span className="skill-meta-chip">{t('skills.allowedToolsCount',{count:skill.allowedTools.length})}</span><span className="skill-meta-chip">{t('skills.promptLength',{count:skill.content.length})}</span></div>
      <div className="skill-card-code-wrap"><div className="skill-card-detail-label">{t('skills.content')}</div><pre className="skill-card-code">{skill.content}</pre></div>
    </WorkbenchDialog>}
  </>;
}

export function StoreSkillItem({
  skill,
  installing,
  getScopeLabel,
  onInstall
}: {
  skill: SkillStoreEntry;
  installing: boolean;
  getScopeLabel: (scope: string) => string;
  onInstall: (skill: SkillStoreEntry) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { t } = useTranslation();
  const sourceTypeLabel = getSkillSourceTypeLabel(skill.sourceType, t);
  const homepageLabel = skill.homepage ? getCompactUrlLabel(skill.homepage) : null;
  const visibleTags = skill.tags.slice(0, 2);
  const remainingTagCount = Math.max(skill.tags.length - visibleTags.length, 0);

  return (
    <article className={`config-card skill-card ${expanded ? 'expanded' : ''}`}>
      <div className="skill-card-header">
        <div className="skill-card-icon">
          {skill.icon ? <span className="skill-card-emoji">{skill.icon}</span> : <IconSkill size={22} />}
        </div>
        <div className="skill-card-main">
          <div className="skill-card-heading">
            <h4 className="skill-card-title">{skill.name}</h4>
            <div className="skill-card-heading-tags">
              {sourceTypeLabel && (
                <span className="skill-badge">{sourceTypeLabel}</span>
              )}
              {skill.installedScopes.length > 0 && (
                <span className="skill-badge is-public">{t('skills.installed')}</span>
              )}
            </div>
          </div>
          <div className="skill-card-meta-row">
            <span className="skill-card-id">ID: {skill.id}</span>
            {skill.version && (
              <span className="skill-badge">
                {t('skills.versionLabel', { version: skill.version })}
              </span>
            )}
            {skill.author && (
              <span className="skill-badge">{t('skills.by', { author: skill.author })}</span>
            )}
          </div>
        </div>
      </div>

      <p className="skill-card-description">
        {skill.description}
      </p>

      <div className="skill-card-inline-meta">
        <span className="skill-card-inline-meta-item">{skill.marketplace || t('skills.unknownSource')}</span>
        {skill.author && <span className="skill-card-inline-meta-item">{t('skills.by', { author: skill.author })}</span>}
        {homepageLabel && <span className="skill-card-inline-meta-item">{homepageLabel}</span>}
      </div>

      <div className="skill-card-chips">
        {skill.installedScopes.map((scope) => (
          <span key={`${skill.id}-${scope}`} className="skill-meta-chip skill-meta-chip-success">
            {t('skills.installedInScope', { scope: getScopeLabel(scope) })}
          </span>
        ))}
        {visibleTags.map((tag) => (
          <span key={`${skill.id}-${tag}`} className="skill-meta-chip">#{tag}</span>
        ))}
        {remainingTagCount > 0 && (
          <span className="skill-meta-chip">+{remainingTagCount}</span>
        )}
      </div>

      <div className="skill-card-footer skill-card-footer-between">
        <button
          type="button"
          className={`skill-card-toggle ${expanded ? 'expanded' : ''}`}
          onClick={() => setExpanded((value) => !value)}
        >
          <span>{expanded ? t('skills.hideContent') : t('skills.showContent')}</span>
          <IconChevronDown size={16} />
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => onInstall(skill)}
          disabled={installing}
        >
          {installing ? t('skills.installing') : t('skills.install')}
        </button>
      </div>

      {expanded && (
        <div className="skill-card-details">
          <div className="skill-card-detail-section">
            <div className="skill-card-detail-label">{t('skills.description')}</div>
            <p className="skill-card-detail-description">{skill.description}</p>
          </div>
          {skill.homepage && (
            <div className="skill-card-detail-section">
              <div className="skill-card-detail-label">{t('skills.homepage')}</div>
              <p className="skill-card-detail-description">{skill.homepage}</p>
            </div>
          )}
          {skill.sourceType && (
            <div className="skill-card-detail-section">
              <div className="skill-card-detail-label">{t('skills.sourceTypeLabel')}</div>
              <p className="skill-card-detail-description">
                {sourceTypeLabel}
              </p>
            </div>
          )}
          {skill.author && (
            <div className="skill-card-detail-section">
              <div className="skill-card-detail-label">{t('skills.authorLabel')}</div>
              <p className="skill-card-detail-description">{skill.author}</p>
            </div>
          )}
          <div className="skill-card-code-wrap">
            <div className="skill-card-detail-label">{t('skills.marketplaceSources')}</div>
            <pre className="skill-card-code">{skill.marketplace || t('skills.unknownSource')}</pre>
          </div>
        </div>
      )}
    </article>
  );
}

function getCompactUrlLabel(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}
