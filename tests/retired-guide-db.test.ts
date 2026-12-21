import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import Database from "better-sqlite3";
import { tempDir } from "./temp-dir.ts";

test("opening a restored database retires only Guide data atomically and can be repeated", () => {
  const dir = tempDir("sonder-guide-upgrade-");
  const open = () => execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", 'import "./server/db.ts"'], {
    env: { ...process.env, DATA_DIR: dir }, stdio: "pipe",
  });
  open();
  const db = new Database(join(dir, "sonder.db"));
  try {
    db.exec(`
      INSERT INTO works VALUES ('work','Book','Author','','',2000);
      INSERT INTO audio_editions(id,work_id,cover,narrator,rating,source_label) VALUES ('audio','work','','',0,'');
      INSERT INTO recordings(id,edition_id) VALUES ('recording','audio');
      INSERT INTO ebook_editions(id,work_id,source,format) VALUES ('ebook','work','kept.epub','epub');
      INSERT INTO user_reader_bookmarks VALUES (1,'mark','ebook','Guide','{}',10);
      INSERT INTO user_reader_checkpoints VALUES (1,'ebook','{"position":12}');
      INSERT INTO alignment_jobs(id,ebook_id,recording_id,data,updated_at) VALUES ('sync','ebook','recording','{}',11);
      INSERT INTO server_downloads(recording_id,book_id,status,progress,created_at,updated_at) VALUES ('recording','audio','ready',1,1,2);
      INSERT INTO guide_jobs(build_id,ebook_edition_id,status,prompt_version,created_at,updated_at) VALUES ('build','ebook','ready','1',1,2);
      INSERT INTO guide_entries VALUES ('entry','build','ebook','Name','person',1,'sentence',0);
      INSERT INTO guide_aliases(entry_id,build_id,surface,normalized_surface,first_ordinal,source) VALUES ('entry','build','Name','name',1,'model');
      INSERT INTO guide_snapshots(entry_id,build_id,chunk_index,start_ordinal,end_ordinal,end_sentence_id,section_index,core_identity,recent_context)
        VALUES ('entry','build',0,1,2,'sentence',0,'Name','Context');
      INSERT INTO guide_mentions(entry_id,build_id,sentence_id,ordinal,section_index,char_start,char_end,surface,is_first_in_section)
        VALUES ('entry','build','sentence',1,0,0,4,'Name',1);
      INSERT INTO guide_spend_log(kind,created_at) VALUES ('jev',1);
      INSERT INTO guide_live_cache(ebook_edition_id,build_id,normalized_query,mode,cutoff_ordinal,answer,created_at)
        VALUES ('ebook','build','name','spoiler_free',2,'Answer',1);
      INSERT INTO guide_section_triage VALUES ('build',0,1);
      INSERT INTO user_guide_state(user_id,ebook_edition_id,updated_at) VALUES (1,'ebook',1);
      INSERT INTO settings VALUES ('appearance','{"reader":{"termHighlights":"smart","mode":"scroll"},"extra":1}'),
        ('guidebook','unchanged'),('zlibToken','unchanged');
      INSERT INTO users VALUES (2,'other',NULL,'user',1);
      INSERT INTO user_settings VALUES (1,'appearance','{"reader":{"termHighlights":null,"size":18}}'),
        (2,'appearance','bad json'),(2,'other','{"reader":{"termHighlights":1}}');
    `);
    const keys = ["guideKey", "jevKey", "guideBaseUrl", "guideModel", "guideProvider", "guideMonthlySpendCap", "guideLiveAiEnabled", "activityPaused:guide"];
    for (const key of keys) db.prepare("INSERT INTO settings VALUES (?, 'old')").run(key);
    const tables = ["guide_jobs", "guide_entries", "guide_aliases", "guide_snapshots", "guide_mentions", "guide_spend_log",
      "guide_live_cache", "guide_section_triage", "user_guide_state"];
    const kept = ["works", "audio_editions", "recordings", "ebook_editions", "alignment_jobs", "server_downloads",
      "user_reader_bookmarks", "user_reader_checkpoints", "users"];
    const rows = (table: string) => db.prepare(`SELECT * FROM ${table}`).all();
    const before = kept.map(rows);
    db.exec("CREATE TRIGGER fail_cleanup BEFORE DELETE ON settings WHEN OLD.key='guideKey' BEGIN SELECT RAISE(ABORT,'stop cleanup'); END");
    assert.throws(open, /stop cleanup/);
    for (const table of tables) assert.equal(rows(table).length, 1, table);
    db.exec("DROP TRIGGER fail_cleanup");
    open();
    open();
    for (const table of tables) assert.deepEqual(rows(table), [], table);
    assert.deepEqual(kept.map(rows), before);
    const read = db.prepare("SELECT value FROM settings WHERE key=?").pluck();
    for (const key of keys) assert.equal(read.get(key), undefined, key);
    for (const key of ["guidebook", "zlibToken"]) assert.equal(read.get(key), "unchanged");
    assert.deepEqual(JSON.parse(String(read.get("appearance"))), { reader: { mode: "scroll" }, extra: 1 });
    const account = db.prepare("SELECT value FROM user_settings WHERE user_id=? AND key=?").pluck();
    assert.equal(account.get(1, "appearance"), '{"reader":{"size":18}}');
    assert.equal(account.get(2, "appearance"), "bad json");
    assert.equal(account.get(2, "other"), '{"reader":{"termHighlights":1}}');
  } finally {
    db.close();
  }
});
