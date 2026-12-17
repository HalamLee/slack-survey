import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SURVEY } from './survey.js';

export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 250; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS surveys (
        id TEXT PRIMARY KEY, team TEXT NOT NULL, channel TEXT NOT NULL,
        creator TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS templates (
        id TEXT PRIMARY KEY, team TEXT NOT NULL, creator TEXT NOT NULL, name TEXT NOT NULL, definition TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS responses (
        survey_id TEXT NOT NULL REFERENCES surveys(id),
        respondent_key TEXT NOT NULL, answers TEXT NOT NULL,
        PRIMARY KEY (survey_id, respondent_key)
      );
    `);
    const columns = db.prepare('PRAGMA table_info(surveys)').all().map(c => c.name);
    for (const [name, type] of Object.entries({
      definition: 'TEXT', status: "TEXT NOT NULL DEFAULT 'published'", request_id: 'TEXT',
      message_ts: 'TEXT', published_at: 'TEXT', closed: 'INTEGER NOT NULL DEFAULT 0'
    })) {
      if (!columns.includes(name)) db.exec(`ALTER TABLE surveys ADD COLUMN ${name} ${type}`);
    }
    if (!db.prepare('PRAGMA table_info(responses)').all().some(c => c.name === 'revision')) {
      db.exec('ALTER TABLE responses ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS survey_request ON surveys(request_id)');
    db.prepare('UPDATE surveys SET definition = ? WHERE definition IS NULL').run(JSON.stringify(DEFAULT_SURVEY));
    db.exec("UPDATE surveys SET published_at = created_at WHERE status = 'published' AND published_at IS NULL; COMMIT");
  } catch (error) {
    db.exec('ROLLBACK');
    db.close();
    throw error;
  }

  // 같은 밀리초에 여러 양식을 저장해도 마지막에 고친 순서를 유지한다.
  const modifiedAt = 'max(?, coalesce((SELECT max(updated_at) FROM templates), 0) + 1)';
  const insertTemplate = db.prepare(`INSERT INTO templates (id, team, creator, name, definition, updated_at)
    VALUES (?, ?, ?, ?, ?, ${modifiedAt}) ON CONFLICT(id) DO NOTHING`);
  const getTemplate = db.prepare('SELECT * FROM templates WHERE id = ? AND team = ? AND creator = ?');
  const listTemplates = db.prepare(`SELECT * FROM templates WHERE team = ? AND creator = ?
    ORDER BY updated_at DESC, rowid DESC LIMIT 21 OFFSET ?`);
  const editTemplate = db.prepare(`UPDATE templates SET name = ?, definition = ?, updated_at = ${modifiedAt}, revision = revision + 1
    WHERE id = ? AND team = ? AND creator = ? AND revision = ?`);
  const deleteTemplate = db.prepare('DELETE FROM templates WHERE id = ? AND team = ? AND creator = ? AND revision = ?');
  const insertSurvey = db.prepare(`INSERT INTO surveys (id, team, channel, creator, created_at, definition, status, request_id)
    SELECT ?, ?, ?, ?, ?, ?, 'pending', ?
    WHERE ? IS NULL OR EXISTS (SELECT 1 FROM templates WHERE id = ? AND team = ? AND creator = ? AND revision = ?)
    ON CONFLICT(request_id) DO UPDATE SET
    id = excluded.id, definition = excluded.definition, created_at = excluded.created_at, status = 'pending'
    WHERE status = 'failed' AND ? = 1`);
  const publish = db.prepare(`UPDATE surveys SET status = 'published', channel = ?, message_ts = ?, published_at = ?
    WHERE id = ? AND status = 'pending'`);
  const recover = db.prepare(`UPDATE surveys SET status = 'published', message_ts = ?,
    published_at = COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', ?, 'unixepoch'), created_at)
    WHERE id = ? AND team = ? AND channel = ? AND status = 'pending'`);
  const fail = db.prepare("UPDATE surveys SET status = 'failed' WHERE id = ? AND status = 'pending'");
  const getSurvey = db.prepare("SELECT * FROM surveys WHERE id = ? AND team = ? AND status = 'published'");
  const list = db.prepare(`SELECT * FROM surveys WHERE team = ? AND channel = ? AND creator = ? AND status = 'published'
    ORDER BY published_at DESC, rowid DESC`);
  const remember = db.prepare('UPDATE surveys SET message_ts = ? WHERE id = ? AND message_ts IS NULL');
  const setClosed = db.prepare("UPDATE surveys SET closed = ? WHERE id = ? AND team = ? AND creator = ? AND status = 'published'");
  const accepting = "EXISTS (SELECT 1 FROM surveys WHERE id = ? AND status = 'published' AND closed = 0)";
  const insertResponse = db.prepare(`INSERT INTO responses (survey_id, respondent_key, answers)
    SELECT ?, ?, ? WHERE ${accepting} ON CONFLICT(survey_id, respondent_key) DO NOTHING`);
  const updateResponse = db.prepare(`UPDATE responses SET answers = ?, revision = revision + 1
    WHERE survey_id = ? AND respondent_key = ? AND revision = ? AND ${accepting}`);
  const getResponses = db.prepare('SELECT answers FROM responses WHERE survey_id = ? ORDER BY rowid');
  const count = db.prepare('SELECT count(*) AS n FROM responses WHERE survey_id = ?');
  const readResponse = db.prepare('SELECT answers, revision FROM responses WHERE survey_id = ? AND respondent_key = ?');
  return {
    template: (id, team, creator) => getTemplate.get(id, team, creator),
    templates: (team, creator, offset = 0) => listTemplates.all(team, creator, offset),
    addTemplate: (id, team, creator, definition, name) =>
      insertTemplate.run(id, team, creator, name, JSON.stringify(definition), Date.now()).changes === 1,
    editTemplate: (id, team, creator, revision, definition, name) =>
      editTemplate.run(name, JSON.stringify(definition), Date.now(), id, team, creator, revision).changes === 1,
    deleteTemplate: (id, team, creator, revision) => deleteTemplate.run(id, team, creator, revision).changes === 1,
    create: (s, request, retryFailed = false) => insertSurvey.run(s.id, s.team, s.channel, s.creator, new Date().toISOString(),
      JSON.stringify(s.definition ?? DEFAULT_SURVEY), request, s.templateId ?? null, s.templateId ?? null,
      s.team, s.creator, s.revision ?? null, Number(retryFailed)).changes === 1,
    publish: (id, channel, ts) => publish.run(channel, ts, new Date().toISOString(), id),
    recover: (id, team, channel, ts) => recover.run(ts, ts, id, team, channel),
    fail: id => fail.run(id),
    survey: (id, team) => getSurvey.get(id, team),
    list: (team, channel, creator) => list.all(team, channel, creator),
    remember: (id, ts) => remember.run(ts, id),
    setClosed: (id, team, creator, closed) => setClosed.run(Number(closed), id, team, creator),
    response: (id, key) => {
      const row = readResponse.get(id, key);
      return row && { answers: JSON.parse(row.answers), revision: row.revision };
    },
    update: (id, key, answers, revision) => updateResponse.run(JSON.stringify(answers), id, key, revision, id).changes === 1,
    save: (id, key, answers) => insertResponse.run(id, key, JSON.stringify(answers), id).changes === 1,
    responses: id => getResponses.all(id).map(r => JSON.parse(r.answers)),
    count: id => count.get(id).n,
    close: () => db.close()
  };
}
