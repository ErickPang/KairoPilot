/** Navigation may hide unused placeholders; drafts, attachments and execution always keep a session visible. */
export const SESSION_HAS_CONTENT_SQL = `(
  COALESCE(sessions.title,'') NOT IN ('','New Chat')
  OR EXISTS(SELECT 1 FROM app_state WHERE key='nav:pin:'||sessions.id)
  OR EXISTS(SELECT 1 FROM messages WHERE session_id=sessions.id)
  OR EXISTS(SELECT 1 FROM runs WHERE session_id=sessions.id)
  OR EXISTS(SELECT 1 FROM message_attachments WHERE session_id=sessions.id)
  OR EXISTS(SELECT 1 FROM context_references WHERE session_id=sessions.id)
  OR EXISTS(SELECT 1 FROM task_message_queue WHERE session_id=sessions.id)
  OR EXISTS(SELECT 1 FROM task_drafts WHERE session_id=sessions.id AND CASE WHEN json_valid(data) THEN
    length(trim(COALESCE(json_extract(data,'$.input'),'')))>0
    OR COALESCE(json_array_length(data,'$.referenceIds'),0)>0
    OR COALESCE(json_array_length(data,'$.attachmentIds'),0)>0
    ELSE 1 END)
)`;
