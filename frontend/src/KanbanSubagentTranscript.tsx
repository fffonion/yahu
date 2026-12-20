import { useEffect, useState } from 'react';
import { ChatTranscript, type ChatMessage } from './ChatTranscript';
import { t } from './i18n';
import { formatSubagentFinalMessages, normalizeSubagentMessages, subagentMessagesUrl } from './subagentProgress';

type KanbanSubagentTranscriptProps = {
  messages: ChatMessage[];
  loading: boolean;
  error: boolean;
};

export function KanbanSubagentTranscript({ messages, loading, error }: KanbanSubagentTranscriptProps) {
  let assistantName: string | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'assistant' && messages[index].model) {
      assistantName = messages[index].model;
      break;
    }
  }

  return <div className="kanban-subagent-transcript" aria-busy={loading}>
    {loading ? <p className="kanban-subagent-transcript-state">{t('subagents.loadingDetails')}</p>
      : error ? <p className="kanban-subagent-transcript-state error" role="alert">{t('subagents.detailsUnavailable')}</p>
        : messages.length > 0 ? <ChatTranscript messages={messages} showReasoning showToolCalls compact={false} assistantName={assistantName} />
          : null}
  </div>;
}

export function KanbanSubagentTranscriptPanel({ sessionId }: { sessionId: string }) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setMessages([]);
    setLoading(true);
    setError(false);
    fetch(subagentMessagesUrl(sessionId), { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return normalizeSubagentMessages(await response.json());
      })
      .then((items) => {
        if (!controller.signal.aborted) setMessages(formatSubagentFinalMessages(items));
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [sessionId]);

  return <KanbanSubagentTranscript messages={messages} loading={loading} error={error} />;
}
