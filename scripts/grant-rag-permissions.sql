-- Run as a superuser (e.g. your Postgres.app user or postgres).
-- Grants the rag user full access to tables and sequences in the rag database.

GRANT USAGE ON SCHEMA public TO rag;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE users TO rag;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE documents TO rag;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE chunks TO rag;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE embeddings TO rag;

GRANT USAGE, SELECT ON SEQUENCE users_id_seq TO rag;
GRANT USAGE, SELECT ON SEQUENCE documents_id_seq TO rag;
GRANT USAGE, SELECT ON SEQUENCE chunks_id_seq TO rag;
GRANT USAGE, SELECT ON SEQUENCE embeddings_id_seq TO rag;
