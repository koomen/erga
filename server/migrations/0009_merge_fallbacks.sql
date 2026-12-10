-- How many times a day a page's tab put what it kept off the network into a new history by a plain merge, because the
-- merge threw (page-runtime/room/collab.ts, adopted): the room counts each tab's report (server/directory/activity.ts),
-- by the document's id and nothing of its text. The admins read it in the operation `analytics`.

CREATE TABLE merge_fallbacks (
  day INTEGER NOT NULL,
  doc_id TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, doc_id)
);
