import { ITERATION_LIMIT_REACHED, MODEL_OUTPUT_TRUNCATED } from '../../shared/runLimits';
import { useTranslation } from '../hooks/useTranslation';
import type { useConversationFeed } from '../hooks/useConversationFeed';
import { KAIRO_INVOKE } from '../../shared/ipc';
import { ConversationProcess } from './ConversationProcess';
import React, { useEffect, useState } from 'react';
import { Wrench, ChevronRight, Search, BookOpen, SquareTerminal } from 'lucide-react';
import { isRunUnsettled } from '../hooks/runtimeEventUtils';
import ReactMarkdown from 'react-markdown';
import { createHistoryPlugins, markdownPlugins } from './conversationMarkdown';
import type { Message } from '../types';
import type { ContextReference, RunSummary, ConversationRound, ConversationItem } from '../../shared/contracts';
import { splitSkillInput } from '../../shared/skillInvocation';
import { IconSkill } from './Icons';
import { AttachmentList } from './AttachmentList';
import { ConversationNavigation } from './ConversationNavigation';
import type { I18nContextValue } from './layout/I18nContext';

interface ChatMessagesPanelProps {
  sessionId: string | null;
  run: RunSummary | null;
  feed: ReturnType<typeof useConversationFeed>;
  onViewReference: (reference: ContextReference) => void;
  containerRef: React.RefObject<HTMLDivElement>;
  loading: boolean;
  onNavigate?: () => void;
  markdownComponents: React.ComponentProps<typeof ReactMarkdown>['components'];
  messagesEndRef: React.RefObject<HTMLDivElement>;
  t: I18nContextValue['t'];
  toRenderableMarkdown: (content?: string) => string;
}

const HistoryPlugins = React.createContext<ReturnType<typeof createHistoryPlugins>>(markdownPlugins);

const MarkdownBody = React.memo(function MarkdownBody({ text, components, final }: {
  text: string; components: MessageBodyProps['markdownComponents']; final: boolean;
}) {
  const history = React.useContext(HistoryPlugins);
  return <div className="markdown-body">
    <ReactMarkdown remarkPlugins={final ? history : markdownPlugins} components={components}>{text}</ReactMarkdown>
  </div>;
});

interface MessageBodyProps {
  onViewReference: (reference: ContextReference) => void;
  markdownComponents: React.ComponentProps<typeof ReactMarkdown>['components'];
  msg: Message;
  final: boolean;
  t: I18nContextValue['t'];
  toRenderableMarkdown: (content?: string) => string;
}

const MessageBody = React.memo(function MessageBody({
  onViewReference,
  markdownComponents,
  msg, final,
  toRenderableMarkdown
}: MessageBodyProps) {
  const shouldRenderPrewrap = msg.role === 'user' || msg.role === 'tool';

  if (shouldRenderPrewrap) {
    const content = msg.content;
    const invocation = msg.role === 'user' ? splitSkillInput(content || '', msg.skillMentions ?? [], true) : null;
    return (
      <div className="message-prewrap">
        {invocation?.selected.length ? <div className="message-skill-input">
          {invocation.selected.map((skill, index) => <span className="composer-skill-token message-skill-token" data-message-skill={skill.id} key={`${skill.id}-${index}`} title={`/${skill.id}`}><IconSkill size={18}/><span>{skill.name}</span></span>)}
          {invocation.text && <span className="message-skill-text">{invocation.text}</span>}
        </div> : content}
        <AttachmentList attachments={msg.attachments} compact />
        {msg.references?.length ? <div className="context-reference-list">{msg.references.map((reference) => <button type="button" onClick={() => onViewReference(reference)} className="context-reference-chip" key={reference.id} title={reference.path}>{reference.kind === 'directory' ? '▤' : '▧'} {reference.name}</button>)}</div> : null}

      </div>
    );
  }

  return <MarkdownBody text={toRenderableMarkdown(msg.content)} components={markdownComponents} final={final}/>;
});

// Pass primitive text props through the memo boundary instead of a new message object.
type MessageRowProps = Omit<MessageBodyProps, 'msg'> & Pick<Message, 'role' | 'content' | 'attachments' | 'references' | 'skillMentions'>;

const MessageRow = React.memo(function MessageRow({
  onViewReference, markdownComponents, t, toRenderableMarkdown, final, ...msg
}: MessageRowProps) {
  return (
    <div className={`message ${msg.role}`}>
      <div className="message-content">
        <MessageBody onViewReference={onViewReference} markdownComponents={markdownComponents}
          msg={msg} final={final} t={t} toRenderableMarkdown={toRenderableMarkdown}/>
      </div>
    </div>
  );
});

type RoundProps = Omit<MessageBodyProps, 'msg' | 'final'> & {
  round: ConversationRound;
  sessionId: string | null;
};

const MemoToolActivity = React.memo(ToolActivity);

const RoundView = React.memo(function RoundView(props: RoundProps) {
  const { round, sessionId, t } = props;
  const row = (item: ConversationItem) => (
    <MessageRow key={item.id} final={item.kind === 'final' && item.status === 'completed'} role={item.kind === 'user' ? 'user' : 'assistant'} content={item.content}
      attachments={item.attachments} references={item.references} skillMentions={item.skillMentions}
      onViewReference={props.onViewReference} markdownComponents={props.markdownComponents}
      t={t} toRenderableMarkdown={props.toRenderableMarkdown}/>
  );
  return <section className="conversation-round" data-conversation-round={round.run.id}>
      {round.items.filter(item => item.kind === 'user' && !item.steering).map(row)}
      <ConversationProcess run={round.run} live={isRunUnsettled(round.run) && round.run.status !== 'paused'}>
        <div className="conversation-process-body">
          {round.items.filter(item => (item.kind !== 'user' || item.steering) && item.kind !== 'final').map(item => item.kind === 'tool' ? <MemoToolActivity key={item.id} item={item} sessionId={sessionId!}/> : row(item))}
          {round.run.error && round.run.error !== ITERATION_LIMIT_REACHED && <p className="workbench-error" role="alert">{round.run.error === MODEL_OUTPUT_TRUNCATED ? t('progress.outputTruncated') : round.run.error}</p>}
          {isRunUnsettled(round.run) && !round.items.some(item => item.status === 'running' && (item.kind === 'tool' || item.kind === 'draft')) && <div className="conversation-activity" role="status" data-run-activity>{t(round.run.status === 'waiting_approval' ? 'progress.waiting' : round.run.status === 'paused' ? 'progress.paused' : 'progress.thinking')}</div>}
        </div>
      </ConversationProcess>
      {round.items.filter(item => item.kind === 'final').map(item => <div className="conversation-final-answer" key={item.id}>{row(item)}</div>)}
    </section>;
});

export const ChatMessagesPanel = React.memo(function ChatMessagesPanel(props: ChatMessagesPanelProps) {
  const { sessionId, feed, containerRef, messagesEndRef, loading, t } = props;
  // Keep parsed history local to a single mounted session, including the empty state.
  const plugins = React.useMemo(() => sessionId ? createHistoryPlugins() : markdownPlugins, [sessionId]);
  const rounds = feed.data?.rounds || [];
  return <div className="conversation-viewport"><div ref={containerRef} className="messages-container">
    {feed.error && <p role="alert" className="workbench-error">{feed.error}</p>}
    {(feed.data?.before || feed.isHistory) && <div className="workbench-history-toolbar">
      <button disabled={!feed.data?.before} onClick={() => { props.onNavigate?.(); feed.earlier(); }}>{t('workbench.viewHistory')}</button>
      {feed.isHistory && <button onClick={feed.recent}>{t('workbench.returnRecent')}</button>}
    </div>}
    {!rounds.length && !loading && <div className="chat-empty-state"><h2 className="chat-empty-title">{t('chat.startTaskTitle')}</h2><p className="chat-empty-description">{t('chat.startTaskDescription')}</p></div>}
    <HistoryPlugins.Provider value={plugins}>
    {rounds.map(round => <RoundView key={round.run.id} round={round} sessionId={sessionId}
      onViewReference={props.onViewReference} markdownComponents={props.markdownComponents}
      t={t} toRenderableMarkdown={props.toRenderableMarkdown}/>)}
    </HistoryPlugins.Provider>
    <div ref={messagesEndRef}/>
  </div><ConversationNavigation sessionId={sessionId} page={feed.navigationPage}
    navigationTarget={feed.navigationTarget} finishNavigation={feed.finishNavigation}
    jumpTo={feed.jumpTo} containerRef={containerRef} onNavigate={props.onNavigate}/></div>;
});

const toolIcons = {
  search: <Search size={15}/>, read: <BookOpen size={15}/>, terminal: <SquareTerminal size={15}/>, tool: <Wrench size={15}/>
};
const toolChevron = <ChevronRight size={13}/>;

export function ToolActivity({ item, sessionId }: { item: ConversationItem; sessionId: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState<{ output?: string; error?: string }>();
  const [error, setError] = useState('');
  useEffect(() => {
    let cancelled = false;
    if (open) void window.kairo.invoke(KAIRO_INVOKE.chatConversationDetails, { sessionId, itemId: item.id }).then(value => { if (!cancelled) setDetails(value as { output?: string; error?: string }); }).catch(reason => { if (!cancelled) setError(String(reason)); });
    return () => { cancelled = true; };
  }, [open, item.id, item.status, sessionId]);
  const activity = item.activity || { action: 'tool', target: item.content, icon: 'tool' };
  const icon = activity.icon === 'search' || activity.icon === 'read' || activity.icon === 'terminal'
    ? toolIcons[activity.icon] : toolIcons.tool;
  const state = item.status === 'running' ? 'running' : item.status === 'failed' ? 'failed' : item.status === 'cancelled' ? 'cancelled' : 'completed';
  const label = state === 'failed' || state === 'cancelled' ? t(`progress.action.${state}`, { target: activity.target || item.content }) : t(`progress.action.${activity.action}.${state}`, { target: activity.target });
  return <details className="conversation-tool" data-tool-activity={item.id} data-tool-status={item.status} open={open} onToggle={event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }}>
    <summary {...(item.status === 'running' ? { 'data-run-activity': true, role: 'status' } : {})}>{icon}<span>{label}</span>{item.status !== 'running' && toolChevron}</summary>
    {open && <>{error && <p role="alert">{error}</p>}{details?.error && <p role="alert">{details.error}</p>}<pre>{details === undefined ? '…' : details.output || (!details.error ? t('progress.action.done') : '')}</pre></>}
  </details>;
}
