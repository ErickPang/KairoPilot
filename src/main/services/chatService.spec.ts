import {beforeEach,describe,expect,it,vi} from 'vitest';
const state=vi.hoisted(()=>({get:vi.fn(),active:vi.fn(),query:vi.fn(),create:vi.fn(),set:vi.fn(),title:vi.fn(),remove:vi.fn(),mutable:vi.fn(),ids:vi.fn(),initialize:vi.fn(),context:vi.fn()}));
vi.mock('../store/chat',()=>({getDb:()=>({prepare:()=>({all:state.ids})}),getSessionById:state.get,createSession:state.create,setActiveSessionId:state.set,updateSessionTitle:state.title,deleteSession:state.remove}));
vi.mock('../store/taskPages',()=>({getOwnedSessionSummary:(_owner:unknown,id:string)=>state.get(id),getActiveSessionSummary:state.active,querySessionPage:state.query}));
vi.mock('./workbenchExecution',()=>({assertTaskMutable:state.mutable}));
vi.mock('./taskSettingsService',()=>({initializeIndependentDirectory:state.initialize,newTaskSettings:()=>({model:'fixture/local'})}));
vi.mock('./projectService',()=>({contextForProjectSession:state.context}));
import {clearActiveAgentSessions,createActiveAgentSession,deleteActiveAgentSession,listActiveAgentSessions,setActiveAgentSession,updateActiveAgentSessionTitle} from './chatService';
beforeEach(()=>{vi.resetAllMocks();state.context.mockReturnValue({});state.query.mockReturnValue({items:[{id:'a',agentId:'old-a'},{id:'b',agentId:'old-b'}]});state.get.mockReturnValue({id:'new',messages:[]});});
describe('unified task service',()=>{
 it('lists both historical sources through an unscoped query',()=>{expect(listActiveAgentSessions()).toHaveLength(2);expect(state.query).toHaveBeenCalledWith(undefined,expect.anything());});
 it('creates a workbench task with explicit settings and its own directory',()=>{state.create.mockReturnValue({id:'new'});createActiveAgentSession('New');expect(state.create).toHaveBeenCalledWith('New','workbench',expect.objectContaining({executionSettings:{model:'fixture/local'}}));expect(state.initialize).toHaveBeenCalledWith('new');});
 it('reuses only an opted-in project placeholder with the same root and execution settings',()=>{
  state.context.mockReturnValue({projectId:'project',executionRoot:'/fixture/project'});
  state.ids.mockReturnValue([{id:'wrong-root',execution_root:'/fixture/old'},{id:'empty',execution_root:'/fixture/project'}]);
  state.get.mockReturnValue({id:'empty',messages:[]});
  expect(createActiveAgentSession('New Chat','project',true).id).toBe('empty');
  expect(state.ids).toHaveBeenCalledWith('workbench','project',JSON.stringify({model:'fixture/local'}));
  expect(state.set).toHaveBeenCalledWith('empty','workbench');
  expect(state.create).not.toHaveBeenCalled();
  expect(state.initialize).not.toHaveBeenCalled();
 });
 it('preserves project authorization checks before attempting reuse',()=>{
  state.context.mockImplementation(()=>{throw new Error('Project is not authorized.');});
  expect(()=>createActiveAgentSession('New Chat','project',true)).toThrow('not authorized');
  expect(state.ids).not.toHaveBeenCalled();
  expect(state.create).not.toHaveBeenCalled();
 });
 it('does not reuse a placeholder when its independent directory is unavailable',()=>{
  state.ids.mockReturnValue([{id:'empty',execution_root:''}]);state.create.mockReturnValue({id:'new'});
  createActiveAgentSession('New Chat',undefined,true);
  expect(state.create).toHaveBeenCalled();expect(state.initialize).toHaveBeenCalledWith('new');
 });
 it('allows viewing another task while execution continues',()=>{state.mutable.mockImplementation(()=>{throw new Error('busy');});expect(()=>setActiveAgentSession('b')).not.toThrow();expect(state.set).toHaveBeenCalledWith('b','workbench');});
 it('renames historical tasks regardless of their old source',()=>{updateActiveAgentSessionTitle('b','renamed');expect(state.title).toHaveBeenCalledWith('b','renamed');});
 it('rejects missing tasks and protects an executing task from deletion',()=>{state.get.mockReturnValue(null);expect(()=>setActiveAgentSession('missing')).toThrow('not found');state.get.mockReturnValue({id:'a'});state.mutable.mockImplementation(()=>{throw new Error('busy');});expect(()=>deleteActiveAgentSession('a')).toThrow('busy');expect(state.remove).not.toHaveBeenCalled();});
 it('clear-all checks every task before deleting anything and is not limited to the first page',()=>{state.ids.mockReturnValue(Array.from({length:150},(_,i)=>({id:String(i)})));clearActiveAgentSessions();expect(state.mutable).toHaveBeenCalledTimes(150);expect(state.remove).toHaveBeenCalledTimes(150);});
});
