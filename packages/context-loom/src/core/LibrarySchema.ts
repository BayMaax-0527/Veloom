// Only the manifest changes when a paragraph moves or the title changes. Paragraphs, verified
// excerpts and the reverse dependency index each have a single owner. No copy of a raw file.
export const librarySchema = `
CREATE TABLE library_heads (
 id TEXT PRIMARY KEY, scope TEXT NOT NULL, source TEXT NOT NULL, physical TEXT NOT NULL,
 slot TEXT NOT NULL, volume INTEGER NOT NULL, revision INTEGER NOT NULL, chars INTEGER NOT NULL,
 updated INTEGER NOT NULL, priority INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('current','history')), held INTEGER NOT NULL DEFAULT 0,
 UNIQUE(scope,slot,volume)
) STRICT;
CREATE INDEX library_authority ON library_heads(scope,held);
CREATE TABLE library_members (
 document TEXT NOT NULL REFERENCES library_heads(id) ON DELETE CASCADE,
 source TEXT NOT NULL, authority TEXT NOT NULL, physical TEXT NOT NULL, PRIMARY KEY(document,source)
) STRICT;
CREATE INDEX library_member ON library_members(authority);
CREATE TABLE library_versions (
 document TEXT NOT NULL REFERENCES library_heads(id) ON DELETE CASCADE, revision INTEGER NOT NULL,
 data TEXT NOT NULL, PRIMARY KEY(document,revision)
) STRICT;
CREATE TABLE library_nodes (
 document TEXT NOT NULL REFERENCES library_heads(id) ON DELETE CASCADE, anchor TEXT NOT NULL,
 revision INTEGER NOT NULL, digest TEXT NOT NULL, data TEXT NOT NULL,
 PRIMARY KEY(document,anchor,revision)
) STRICT;
CREATE TABLE library_current (
 document TEXT NOT NULL, anchor TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL,
 PRIMARY KEY(document,anchor),
 FOREIGN KEY(document,anchor,revision) REFERENCES library_nodes(document,anchor,revision) ON DELETE CASCADE
) STRICT;
CREATE TABLE library_claims (
 scope TEXT NOT NULL, ref TEXT NOT NULL, record TEXT NOT NULL, origin TEXT NOT NULL, occurred INTEGER NOT NULL,
 data TEXT NOT NULL, PRIMARY KEY(scope,ref)
) STRICT;
CREATE INDEX library_origin ON library_claims(origin);
CREATE TABLE library_index (
 document TEXT NOT NULL, anchor TEXT NOT NULL, scope TEXT NOT NULL, ref TEXT NOT NULL,
 PRIMARY KEY(document,anchor,ref),
 FOREIGN KEY(document,anchor) REFERENCES library_current(document,anchor) ON DELETE CASCADE,
 FOREIGN KEY(scope,ref) REFERENCES library_claims(scope,ref) ON DELETE CASCADE
) STRICT;
CREATE INDEX library_ref ON library_index(scope,ref);
CREATE TABLE library_uses (
 context TEXT NOT NULL, document TEXT NOT NULL REFERENCES library_heads(id) ON DELETE CASCADE,
 anchor TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL,
 PRIMARY KEY(context,document,anchor)
) STRICT;
CREATE INDEX library_dependents ON library_uses(document,anchor);
CREATE TABLE library_requests (
 id TEXT PRIMARY KEY, hash TEXT NOT NULL, document TEXT NOT NULL, revision INTEGER NOT NULL,
 FOREIGN KEY(document,revision) REFERENCES library_versions(document,revision) ON DELETE CASCADE
) STRICT;
CREATE TABLE library_coverage (scope TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
CREATE TABLE library_hidden (
 document TEXT NOT NULL REFERENCES library_heads(id) ON DELETE CASCADE, anchor TEXT NOT NULL,
 signature TEXT NOT NULL, PRIMARY KEY(document,anchor)
) STRICT;
CREATE TABLE library_recovery (id TEXT PRIMARY KEY, physical TEXT NOT NULL, data TEXT NOT NULL) STRICT;
`;

// A capability bound to an actual local body edit. Neither a restored version
// nor the generic "human" flag can create a new personal obligation.
export const authoredSchema = `
CREATE TABLE hand_commitments (
 document TEXT NOT NULL, anchor TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL,
 owner TEXT NOT NULL, authored TEXT NOT NULL, sentences TEXT NOT NULL, PRIMARY KEY(document,anchor),
 FOREIGN KEY(document,anchor,revision) REFERENCES library_nodes(document,anchor,revision) ON DELETE CASCADE
) STRICT;
`;
