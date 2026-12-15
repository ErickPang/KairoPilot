import {IconShield} from './Icons';
import {useTranslation} from '../hooks/useTranslation';
import type {ConfirmationRequest} from '../types';
import type {ApprovalDecisionScope} from '../../shared/contracts';
import {Select} from './Select';
function publicArguments(value:unknown):unknown {
  if(Array.isArray(value))return value.map(publicArguments);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).filter(([key])=>!key.startsWith('__')).map(([key,item])=>[key,publicArguments(item)]));
  return value;
}
export function ApprovalCard({request,busy,onConfirm,onDeny,stopAction}:{request:ConfirmationRequest;busy:boolean;onConfirm:(scope?:ApprovalDecisionScope)=>void;onDeny:()=>void;stopAction?:import('react').ReactNode}) {
  const {t}=useTranslation();const args=publicArguments(request.args) as Record<string,unknown>;
  const kind = ({
    execute_command: 'terminal', web_search: 'search', fetch_webpage: 'webpage',
    http_request: 'http', write_file: 'write', edit_file: 'edit', delete_file: 'delete',
    run_skill_script: 'script', job_kill: 'stopJob'
  } as const);
  const label = Object.hasOwnProperty.call(kind, request.tool) ? kind[request.tool as keyof typeof kind]
    : request.tool.startsWith('plugin_') ? 'plugin' : 'tool';
  const reason = request.approvalMode === 'on_change' ? 'change'
    : request.approvalMode === 'on_external' ? 'external'
    : request.approvalMode === 'on_write' ? 'write'
    : request.approvalMode === 'always' ? 'always' : undefined;
  const preview=args.command?`${args.command} ${Array.isArray(args.args)?args.args.join(' '):''}`.trim():String(args.query||args.path||args.file_path||args.url||args.scriptPath||args.name||request.tool);
  const risk=request.riskLevel==='low'||request.riskLevel==='high'||request.riskLevel==='critical'?request.riskLevel:'medium';
  const destructive=risk==='high'||risk==='critical';
  return <section className={`inline-approval ${destructive?'is-destructive':''}`} data-inline-approval={request.id} aria-label={t('approval.heading')} onKeyDown={event=>{if(event.key==='Escape'&&!busy){event.preventDefault();event.stopPropagation();onDeny();}}}>
    <div className="inline-approval-heading"><IconShield size={17}/><strong>{t(`approval.tool.${label}`)}</strong></div>
    <p className="inline-approval-description">{reason ? t(`approval.reason.${reason}`) : t('approval.description')} {destructive && t('modal.requestDescHighRisk')}</p>
    <pre className="inline-approval-preview">{request.tool === 'http_request' && String(args.method || 'GET') + ' '}{preview}</pre>
    <details><summary>{t('approval.details')}</summary><code>{request.tool}</code><pre>{JSON.stringify(args,null,2)}</pre><p>{t('modal.riskLevel')}: {t(`modal.risk.${risk}`)}</p>{request.redacted&&<p>{t('modal.redactedNotice')}</p>}</details>
    <div className="inline-approval-actions">{stopAction&&<span className="approval-stop-action">{stopAction}</span>}<button type="button" className="btn btn-secondary" data-approval-action="deny" disabled={busy} onClick={onDeny}>{t('approval.deny')}</button><div className={`approval-allow-group ${destructive?'is-destructive':''}`}>
      <button type="button" className={`btn ${destructive?'btn-danger':'btn-primary'}`} data-approval-action="allow" disabled={busy} onClick={()=>onConfirm('once')}>{t('approval.allowOnce')}</button>
      {request.sessionApproval&&<Select className="approval-scope-select" popoverClassName="approval-scope-popover" aria-label={t('approval.chooseScope')} disabled={busy} value="once" displayValue=" " placement="top" align="end" onChange={scope=>onConfirm(scope as ApprovalDecisionScope)} options={[
        {value:'once',label:t('approval.allowOnce'),description:t('approval.onceDescription')},
        {value:'session',label:t(request.sessionApproval.kind==='origin'?'approval.allowSite':'approval.allowSession'),
          description:request.sessionApproval.kind==='origin'?t('approval.siteDescription',{target:request.sessionApproval.target}):undefined},
        ...(request.sessionApproval.kind==='origin'?[{value:'session_network_read',label:t('approval.allowWebRead'),description:t('approval.webReadDescription')}]:[])
      ]}/>}
    </div></div>
  </section>;
}
