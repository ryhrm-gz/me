-- Full-text search over memories and source messages.
-- trigram works for Japanese (no word boundaries); terms shorter than 3 characters are handled with LIKE in code.
-- Hand-written because drizzle-kit cannot generate virtual tables or triggers.

CREATE VIRTUAL TABLE `memories_fts` USING fts5(
	summary, content, search_queries,
	content='memories', content_rowid='rowid', tokenize='trigram'
);
--> statement-breakpoint
CREATE TRIGGER `memories_fts_ai` AFTER INSERT ON `memories` BEGIN
	INSERT INTO memories_fts(rowid, summary, content, search_queries)
	VALUES (new.rowid, new.summary, new.content, new.search_queries);
END;
--> statement-breakpoint
CREATE TRIGGER `memories_fts_ad` AFTER DELETE ON `memories` BEGIN
	INSERT INTO memories_fts(memories_fts, rowid, summary, content, search_queries)
	VALUES ('delete', old.rowid, old.summary, old.content, old.search_queries);
END;
--> statement-breakpoint
CREATE TRIGGER `memories_fts_au` AFTER UPDATE OF summary, content, search_queries ON `memories` BEGIN
	INSERT INTO memories_fts(memories_fts, rowid, summary, content, search_queries)
	VALUES ('delete', old.rowid, old.summary, old.content, old.search_queries);
	INSERT INTO memories_fts(rowid, summary, content, search_queries)
	VALUES (new.rowid, new.summary, new.content, new.search_queries);
END;
--> statement-breakpoint
CREATE VIRTUAL TABLE `messages_fts` USING fts5(
	content, content='messages', content_rowid='rowid', tokenize='trigram'
);
--> statement-breakpoint
CREATE TRIGGER `messages_fts_ai` AFTER INSERT ON `messages` BEGIN
	INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
END;
--> statement-breakpoint
CREATE TRIGGER `messages_fts_ad` AFTER DELETE ON `messages` BEGIN
	INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
END;
--> statement-breakpoint
CREATE TRIGGER `messages_fts_au` AFTER UPDATE OF content ON `messages` BEGIN
	INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
	INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
END;
