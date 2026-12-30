import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { createHash } from 'node:crypto';
import { getDb } from '../store/chat';
import { assertWorkbenchIdle } from './workbenchExecution';

function storageCleanupPlan(retentionDays = 30) {
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 7 || retentionDays > 3650) throw new Error('Retention must be 7–3650 days.');
  const cutoff = Date.now() - retentionDays * 86400000;
  const db = getDb();
  const candidates = db.prepare(`SELECT c.id, length(CAST(c.snapshot AS BLOB)) AS bytes FROM context_snapshots c JOIN runs r ON r.id=c.run_id
    WHERE c.created_at<? AND r.status IN ('completed','failed','cancelled')
    AND NOT EXISTS(SELECT 1 FROM approval_records a WHERE a.run_id=c.run_id AND a.status='pending')
    AND EXISTS(SELECT 1 FROM context_snapshots newer WHERE newer.run_id=c.run_id AND newer.step_id IS c.step_id AND (newer.created_at>c.created_at OR (newer.created_at=c.created_at AND newer.rowid>c.rowid)))
    ORDER BY c.rowid`).all(cutoff) as {id:string;bytes:number}[];
  const counts=db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(length(CAST(snapshot AS BLOB))),0) AS bytes FROM context_snapshots').get() as {count:number;bytes:number};
  let databaseBytes=0;
  for(const suffix of ['', '-wal','-shm']) {try{databaseBytes+=fs.statSync(path.join(app.getPath('userData'),'kairopilot.db'+suffix)).size;}catch{/* A WAL file may not exist. */}}
  const token=createHash('sha256').update(JSON.stringify({retentionDays,candidates})).digest('hex');
  return {ids:candidates.map(row=>row.id),report:{retentionDays,databaseBytes,snapshotCount:counts.count,snapshotBytes:counts.bytes,reclaimableBytes:candidates.reduce((sum,row)=>sum+row.bytes,0),candidateCount:candidates.length,token}};
}
export function previewStorageCleanup(retentionDays=30) { return storageCleanupPlan(retentionDays).report; }
export function cleanStorageSnapshots(retentionDays:number, token:string) {
  assertWorkbenchIdle();
  return getDb().transaction(()=>{
    const {report,ids}=storageCleanupPlan(retentionDays);
    if(report.token!==token)throw new Error('Storage changed. Preview again before confirming.');
    const remove=getDb().prepare('DELETE FROM context_snapshots WHERE id=?');
    for(const id of ids)remove.run(id);
    return {deletedCount:ids.length,...previewStorageCleanup(retentionDays)};
  })();
}
