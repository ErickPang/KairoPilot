import {IconSettings} from './Icons';
import {useTranslation} from '../hooks/useTranslation';

export function SidebarIdentityFooter({name,disabled,onOpenSettings}:{name:string;disabled:boolean;onOpenSettings:()=>void}){
 const {t}=useTranslation();
 return <div className="sidebar-identity-footer" data-sidebar-identity>
  <svg width="21" height="21" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M2 4 10 1v12l-8 9zM12 2h10L12 13zM11 15l4-4 8 11H13l-5-4z"/>
  </svg><span title={name||'KairoPilot'}>{name||'KairoPilot'}</span>
  <button type="button" data-nav-tab="settings" className="workbench-icon-button workbench-settings-entry" disabled={disabled} onClick={onOpenSettings} title={t('nav.settings')} aria-label={t('nav.settings')}><IconSettings size={18}/></button>
 </div>;
}
