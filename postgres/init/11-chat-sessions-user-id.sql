-- Add user_id to chat_sessions if missing (e.g. 09 was run before this was added, or 09 was skipped).
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS user_id BIGINT REFERENCES users(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_chat_sessions_user_id ON chat_sessions(user_id);
