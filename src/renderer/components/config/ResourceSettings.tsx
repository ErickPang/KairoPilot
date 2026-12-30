import {useEffect,useState} from 'react';
import {KAIRO_INVOKE as C} from '../../../shared/ipc';
import {useTranslation} from '../../hooks/useTranslation';
import type {ExecutionLimits,StorageCleanupPreview} from '../../../shared/contracts';
export function ResourceSettings(){
 const {t}=useTranslation();
 const [ready,setReady]=useState(false);
 const [limits,setLimits]=useState<ExecutionLimits>({maxConcurrent:4,serializeDirectoryWrites:true});
 const [days,setDays]=useState(30);
 const [report,setReport]=useState<StorageCleanupPreview>();
 const [confirm,setConfirm]=useState(false);const [busy,setBusy]=useState(false);const [error,setError]=useState('');const [saved,setSaved]=useState(false);
 useEffect(()=>{let active=true;void window.kairo.invoke(C.executionLimitsGet).then(value=>{if(active){setLimits(value);setReady(true);}}).catch(reason=>{if(active)setError(String(reason));});return()=>{active=false;};},[]);
 const act=async(work:()=>Promise<unknown>)=>{setBusy(true);setError('');try{await work();}catch(reason){setError(String(reason));}finally{setBusy(false);}};
 return <section className="config-card"><h3>{t('product.resourceSettings')}</h3>
 <label>{t('product.concurrentLimit')}<input className="form-control" type="number" min={1} max={16} value={limits.maxConcurrent} onChange={event=>{setSaved(false);setLimits({...limits,maxConcurrent:Number(event.target.value)});}}/></label>
 <label><input type="checkbox" checked={limits.serializeDirectoryWrites} onChange={event=>{setSaved(false);setLimits({...limits,serializeDirectoryWrites:event.target.checked});}}/>{t('product.serializeDirectory')}</label><p className="form-help">{t('product.concurrentHelp')}</p>
 <button disabled={busy||!ready} onClick={()=>void act(async()=>{await window.kairo.invoke(C.executionLimitsSave,limits);setSaved(true);})}>{t('common.save')}</button>{saved&&<p role="status">{t('workbench.settingsSaved')}</p>}
 <h3>{t('product.storage')}</h3><label>{t('product.retentionDays')}<input className="form-control" type="number" min={7} max={3650} value={days} onChange={event=>{setDays(Number(event.target.value));setReport(undefined);setConfirm(false);}}/></label>
 <button disabled={busy} onClick={()=>void act(async()=>{setReport(await window.kairo.invoke(C.storagePreview,days));setConfirm(false);})}>{t('product.previewCleanup')}</button>
 {report&&<div role="status"><p>{t('product.storageSummary',{database:(report.databaseBytes/1048576).toFixed(1),count:report.snapshotCount,candidates:report.candidateCount,reclaim:(report.reclaimableBytes/1048576).toFixed(1)})}</p><p>{t('product.cleanupHelp')}</p>
 {report.candidateCount>0&&<><label><input type="checkbox" checked={confirm} onChange={event=>setConfirm(event.target.checked)}/>{t('product.confirmCleanup',{count:report.candidateCount})}</label><button disabled={busy||!confirm} onClick={()=>void act(async()=>{setReport(await window.kairo.invoke(C.storageClean,{retentionDays:days,token:report.token}));setConfirm(false);})}>{t('product.cleanSnapshots')}</button></>}
 </div>}
 {error&&<p role="alert" className="workbench-error">{error}</p>}
 </section>;
}
