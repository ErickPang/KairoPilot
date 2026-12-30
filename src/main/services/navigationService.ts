import { getDb } from '../store/chat';
import { requireTask } from './taskSettingsService';
import { listActiveProjects } from './projectService';

export function pinConversation(sessionId: string, pinned: boolean) {
  requireTask(sessionId);
  const db = getDb();
  if (pinned) {
    const count = db.prepare("SELECT COUNT(*) AS count FROM app_state JOIN sessions ON app_state.key='nav:pin:'||sessions.id").get() as { count: number };
    if (count.count >= 100 && !db.prepare('SELECT 1 FROM app_state WHERE key=?').get(`nav:pin:${sessionId}`)) throw new Error('At most 100 conversations may be pinned.');
    db.prepare('INSERT OR REPLACE INTO app_state(key,value) VALUES(?,?)').run(`nav:pin:${sessionId}`, String(Date.now()));
  } else db.prepare('DELETE FROM app_state WHERE key=?').run(`nav:pin:${sessionId}`);
}
export function moveProject(projectId: string, direction: 'up' | 'down') {
  const items = listActiveProjects();
  const index = items.findIndex(project => project.id === projectId && project.authorized);
  if (index < 0) throw new Error('Project not found or not authorized.');
  const target = index + (direction === 'up' ? -1 : 1);
  if (target < 0 || target >= items.length) return;
  [items[index], items[target]] = [items[target], items[index]];
  getDb().prepare('INSERT OR REPLACE INTO app_state(key,value) VALUES(?,?)').run('nav:project-order', JSON.stringify(items.map(project => project.id)));
}
