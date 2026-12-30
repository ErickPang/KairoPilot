import { ITERATION_LIMIT_REACHED, MODEL_OUTPUT_TRUNCATED } from '../../shared/runLimits';
import {useEffect,useState,useRef} from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {KAIRO_INVOKE as C} from '../../shared/ipc';
import type {ArtifactDiff,TaskResults,TaskArtifact,VerificationRecord} from '../../shared/contracts';
import type {RunSummary} from '../types';
import {useTranslation} from '../hooks/useTranslation';
import { FilePreview } from './FilePreview';
import { ChevronLeft, FileText, ChevronRight } from 'lucide-react';
import {DiffViewer} from './DiffViewer';
import {deliveryForRun} from './taskDelivery';

export function TaskResultsPanel({run,sessionId,onOpenFile,onReference,acceptance}:{
 run:RunSummary|null;sessionId:string|null;onOpenFile:(path:string, expanded?:boolean)=>void;
 onReference?:(path:string)=>void;acceptance?:string;
}){
 const {t}=useTranslation();
 const viewKey=`${sessionId}:${run?.id||''}`;const currentView=useRef(viewKey);currentView.current=viewKey;const alive=useRef(true);
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
 const [selected, setSelected] = useState<{view:string;id:string} | null>(null);
 const [results,setResults]=useState<TaskResults>({artifacts:[],verifications:[]});
 const [diff,setDiff]=useState<ArtifactDiff|null>(null);
 const [workingDiff,setWorkingDiff]=useState<{available:boolean;diff:string;omittedFiles?:number}|null>(null);
 const [error,setError]=useState('');const [isLoading,setIsLoading]=useState(false);
 useEffect(()=>{setResults({artifacts:[],verifications:[]});setSelected(null);},[viewKey]);
 useEffect(()=>{
  let current=true;setDiff(null);setWorkingDiff(null);
  if(!sessionId)return;
  setIsLoading(true);setError('');
  void window.kairo.invoke(C.chatGetTaskResults,sessionId).then(value=>{if(current)setResults(value);})
   .catch(reason=>{if(current)setError(String(reason));}).finally(()=>{if(current)setIsLoading(false);});
  return()=>{current=false;};
 },[sessionId,run?.id,run?.status,run?.updatedAt]);
 const delivery=deliveryForRun(results,run?.id);
 const [busy,setBusy]=useState(false);
 const [artifactPath,setArtifactPath]=useState('');
 const loadEvidence=async<T,>(load:()=>Promise<T>,apply:(value:T)=>void)=>{
  setError('');setBusy(true);const key=viewKey;
  try{const value=await load();if(alive.current&&currentView.current===key)apply(value);}catch(reason){if(alive.current&&currentView.current===key)setError(String(reason));}finally{if(alive.current&&currentView.current===key)setBusy(false);}
 };
 useEffect(()=>setBusy(false),[viewKey]);
 const canPreview = (item: TaskArtifact) => item.operation !== 'deleted' && item.availability !== 'missing' && item.availability !== 'denied';
 const preview = selected?.view === viewKey ? results.artifacts.find(item => item.id === selected.id && canPreview(item)) : undefined;
 if (preview) return <section className="result-preview">
   <button type="button" className="result-back" onClick={() => setSelected(null)}>
     <ChevronLeft size={16}/>{t('workbench.results')}
   </button>
   <FilePreview key={preview.id} filePath={preview.path} onInsertPath={onReference} isExpanded={false} onToggleExpand={() => onOpenFile(preview.path, true)}/>
 </section>;
 const renderArtifact=(artifact:TaskArtifact)=><li key={artifact.id} data-delivery-artifact={artifact.id}>
  <button type="button" className="result-file" disabled={!canPreview(artifact)} title={artifact.path} onClick={() => setSelected({view:viewKey,id:artifact.id})}>
   <FileText size={16}/><strong>{artifact.path.split(/[/\\]/).pop()}</strong><ChevronRight size={14}/>
  </button>
  <span>{artifact.source==='registered'?t('product.registered'):t(`workbench.artifact.${artifact.operation}`)} · {t(`workbench.availability.${artifact.availability||'available'}`)}</span>
  <div className="delivery-actions">
   <button disabled={!canPreview(artifact)} onClick={()=>onOpenFile(artifact.path)}>{t('batch1.preview')}</button>
   <button data-delivery-reference disabled={!onReference||!canPreview(artifact)} onClick={()=>onReference?.(artifact.path)}>{t('batch1.continueWithArtifact')}</button>
  </div>
  <details className="delivery-artifact-details"><summary>{t('workbench.artifactDetails')}</summary>
   <small>{new Date(artifact.createdAt).toLocaleString()} · Run {artifact.runId.slice(0,8)}</small>
   <p className="workbench-mono">{artifact.path}</p>
   <button disabled={busy||!artifact.diffAvailable||artifact.availability==='denied'} onClick={()=>void loadEvidence(()=>window.kairo.invoke(C.chatGetArtifactDiff,artifact.id),setDiff)}>{t('workbench.savedDiff')}</button>
  </details>
 </li>;
 const renderVerification=(record:VerificationRecord)=><li key={record.id}>
  <strong>{t(`workbench.verification.${record.status}`)}{record.exitCode===undefined?'':` · exit ${record.exitCode}`}</strong>
  <code>{record.command}</code><small title={record.cwd}>{record.cwd} · Run {record.runId.slice(0,8)}</small>
  {record.outputAvailable===false?<p>{t('workbench.availability.denied')}</p>:<details><summary>{t('workbench.commandOutput')}</summary><pre>{record.stdout}{record.stderr?`\n${record.stderr}`:''}</pre></details>}
 </li>;
 return <section className="workbench-results" data-delivery-run={run?.id||''} data-delivery-ready={!isLoading}>
  <h2>{t('batch1.delivery')}</h2>
  {run&&sessionId&&<details className="result-register">
    <summary>{t('product.registerArtifact')}</summary>
    <form onSubmit={event=>{event.preventDefault();void loadEvidence(async()=>{await window.kairo.invoke(C.artifactRegister,{sessionId,runId:run.id,path:artifactPath});return window.kairo.invoke(C.chatGetTaskResults,sessionId);},setResults);}}><label>{t('product.artifactPath')}<input className="form-control" value={artifactPath} onChange={event=>setArtifactPath(event.target.value)} placeholder={t('product.artifactPath')}/></label><button disabled={busy||!artifactPath.trim()}>{t('product.registerArtifact')}</button><small>{t('product.artifactHelp')}</small></form>
  </details>}

  {run&&<p className="delivery-goal" title={run.goal}>{run.goal}</p>}
  {isLoading&&<p role="status">{t('common.loading')}</p>}{error&&<p className="workbench-error" role="alert">{error}</p>}
  {!isLoading&&<>
   <p className={`delivery-verification is-${delivery.verificationStatus}`} role="status" data-current-verification={delivery.verificationStatus}>{t(`workbench.currentVerification.${delivery.verificationStatus}`)}</p>
   {(!run||run.status!=='completed')&&<p className="workbench-result-notice">{t('batch1.runNotCompleted')}{run?.error && run.error !== ITERATION_LIMIT_REACHED ? ` · ${run.error === MODEL_OUTPUT_TRUNCATED ? t('progress.outputTruncated') : run.error}` : ''}</p>}
   {delivery.unavailableCount>0&&<p className="workbench-error">{t('batch1.changedArtifacts',{count:delivery.unavailableCount})}</p>}
   <section className="delivery-section">
   <h3>{t('workbench.taskArtifacts')} <span className="delivery-count">{delivery.artifacts.length}</span></h3>
   {!delivery.artifacts.length&&<p className="workbench-panel-empty">{t('workbench.noArtifacts')}</p>}
   <ul className="workbench-evidence-list" data-current-artifacts>{delivery.artifacts.map(renderArtifact)}</ul>
   </section>
   <details className="delivery-details" data-delivery-verifications open={delivery.verificationStatus==='failed'}>
   <summary>{t('workbench.verificationEvidence')} <span className="delivery-count">{delivery.verifications.length}</span></summary>
   <p className="workbench-result-notice">{t('workbench.verificationNotice')}</p>
   <ul className="workbench-evidence-list" data-current-verifications>{delivery.verifications.map(renderVerification)}</ul>
   </details>
   <details className="delivery-details" data-delivery-changes>
   <summary>{t('workbench.changeSummary')} <span className="delivery-count">{delivery.changes.length}</span></summary>
   <ul className="workbench-evidence-list">{delivery.changes.map(change=><li key={change.path}>
    <strong title={change.path}>{change.path.split(/[/\\]/).pop()}</strong><span>{t(`workbench.change.${change.operation}`)} · {change.artifactIds.length} {t('workbench.recordedOperations')}</span>
    {change.hasDiscontinuity&&<p className="workbench-error">{t('workbench.changeDiscontinuity')}</p>}
    <button disabled={busy||!change.diffAvailable||change.availability==='denied'} onClick={()=>{
     void loadEvidence(()=>window.kairo.invoke(C.chatGetTaskChangeDiff,{sessionId:sessionId!,path:change.path,runId:run!.id}),setDiff);
    }}>{t('workbench.reviewChangeSummary')}</button>
   </li>)}</ul>
   </details>
   <details className="delivery-details">
   <summary>{t('batch1.needsReview')}</summary>
   <ul className="delivery-review-list">
    <li>{t('batch1.confirmRequirements')}</li>
    {!delivery.verifications.length&&<li>{t('workbench.unverified')}</li>}
    {delivery.verificationStatus==='failed'&&<li>{t('batch1.failedChecks')}</li>}
   </ul>
   {acceptance&&<><h4>{t('w4.acceptance')}</h4><p>{acceptance}</p></>}
   <p className="workbench-result-notice">{t('batch1.deliveryHelp')}</p>
   <p className="workbench-result-notice">{t('workbench.artifactSourceNotice')}</p>
   {run&&<small>{t('batch1.thisRun')} · {run.id.slice(0,8)}</small>}
   </details>
   {run?.finalResponse&&<details className="workbench-result-response"><summary>{t('workbench.assistantResponse')}</summary><div className="workbench-result-body"><ReactMarkdown remarkPlugins={[remarkGfm]}>{run.finalResponse}</ReactMarkdown></div></details>}
   {(delivery.historyArtifacts.length>0||delivery.historyVerifications.length>0)&&<details className="delivery-history" data-delivery-history><summary>{t('batch1.previousResults')} · {delivery.historyArtifacts.length+delivery.historyVerifications.length}</summary><ul className="workbench-evidence-list">{delivery.historyArtifacts.map(renderArtifact)}{delivery.historyVerifications.map(renderVerification)}</ul></details>}
  </>}
  {diff&&<div className="workbench-evidence-diff"><p>{t('workbench.savedDiffNotice')}</p><button onClick={()=>setDiff(null)}>{t('common.close')}</button><DiffViewer oldText={diff.oldText} newText={diff.newText} filePath={diff.path}/></div>}
  <details className="delivery-working-diff"><summary>{t('workbench.workingDirectoryDiff')}</summary><p className="workbench-result-notice">{t('workbench.workingDiffNotice')}</p>
   <button disabled={!sessionId||busy} onClick={()=>{setWorkingDiff(null);void loadEvidence(()=>window.kairo.invoke(C.chatGetWorkingDiff,sessionId!),setWorkingDiff);}}>{t('workbench.readWorkingDiff')}</button>
   {workingDiff&&<div className="workbench-evidence-diff">{workingDiff.omittedFiles?<p>{t('workbench.diffOmitted',{count:workingDiff.omittedFiles})}</p>:null}<pre>{workingDiff.available?workingDiff.diff||t('workbench.noTrackedChanges'):t('workbench.gitDiffUnavailable')}</pre></div>}
  </details>
 </section>;
}
