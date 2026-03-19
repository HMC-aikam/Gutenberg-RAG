-- Add password_hash if missing (e.g. table was created with different column name).
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;

-- If you had a column named "password" instead, uncomment and run once (then drop the old column):
-- UPDATE users SET password_hash = password WHERE password_hash IS NULL AND password IS NOT NULL;
-- ALTER TABLE users DROP COLUMN IF EXISTS password;
