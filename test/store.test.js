import test from 'node:test';
import assert from 'node:assert/strict';
import { temporaryPath } from './temporary.js';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.js';
import { DEFAULT_SURVEY, definitionOf } from '../src/survey.js';

const survey = { id: 'a', team: 't', channel: 'c', creator: 'u' };

test('이전 스키마를 두 번 열어도 세 설문과 다섯 응답, 기존 초안이 유지된다', t => {
  const path = temporaryPath(t);
  const savedDefinition = { title: '둘', visibility: 'all', questions: [
    { q: '어느 날이 좋나요?', o: ['월요일', '화요일'], multiple: false, max: null, other: false }
  ] };
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE surveys (id TEXT PRIMARY KEY, team TEXT, channel TEXT, creator TEXT, created_at TEXT, definition TEXT);
    CREATE TABLE responses (survey_id TEXT REFERENCES surveys(id), respondent_key TEXT, answers TEXT, PRIMARY KEY (survey_id, respondent_key));
    CREATE TABLE drafts (survey_id TEXT REFERENCES surveys(id), respondent_key TEXT, answers TEXT, PRIMARY KEY (survey_id, respondent_key));
    INSERT INTO surveys VALUES ('a','t','c','u','2026-01-01',NULL),('b','t','c','u','2026-01-02','{"title":"둘"}'),('c','t','c','u','2026-01-03','{"title":"셋"}');
    INSERT INTO responses VALUES ('a','1','[{"values":["1"]}]'),('b','1','[]'),('b','2','[]'),('c','1','[]'),('c','2','[]');
    INSERT INTO drafts VALUES ('b','2','[1]');
  `);
  db.prepare("UPDATE surveys SET definition = ? WHERE id = 'b'").run(JSON.stringify(savedDefinition));
  t.after(() => db.close());
  for (let i = 0; i < 2; i++) {
    const store = openStore(path);
    t.after(() => store.close());
    assert.deepEqual(JSON.parse(store.survey('a', 't').definition), DEFAULT_SURVEY);
    assert.deepEqual(definitionOf(store.survey('b', 't')), savedDefinition);
    assert.equal(store.list('t', 'c', 'u').length, 3);
    assert.equal(db.prepare('SELECT count(*) AS n FROM responses WHERE revision = 1').get().n, 5);
    assert.deepEqual(store.responses('a'), [[{ values: ['1'] }]]);
    assert.equal(db.prepare('SELECT answers FROM drafts').get().answers, '[1]');
  }
});

test('게시권을 한 번만 얻고 성공한 채널과 시각으로만 조회한다', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  assert.equal(store.create(survey, 'request'), true);
  assert.equal(store.create({ ...survey, id: 'b' }, 'request'), false);
  assert.deepEqual(store.list('t', 'c', 'u'), []);
  assert.equal(store.save('a', 'k', []), false);
  store.publish('a', 'new', '1.23');
  const row = store.list('t', 'new', 'u')[0];
  assert.equal(row.message_ts, '1.23');
  assert.equal(row.status, 'published');
  assert.deepEqual(JSON.parse(row.definition), DEFAULT_SURVEY);
  assert.notEqual(definitionOf(row), DEFAULT_SURVEY);
  assert.deepEqual(store.list('t', 'new', 'other'), []);
});

test('마감과 수정 버전은 DB 쓰기 시점에 검사한다', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.create(survey, 'request');
  store.publish('a', 'c', '1');
  assert.ok(store.save('a', 'k', [0]));
  assert.ok(store.update('a', 'k', [1], 1));
  assert.equal(store.update('a', 'k', [0], 1), false);
  store.setClosed('a', 't', 'u', true);
  assert.equal(store.save('a', 'other', [1]), false);
  assert.equal(store.update('a', 'k', [2], 2), false);
  assert.deepEqual(store.response('a', 'k'), { answers: [1], revision: 2 });
});

test('양식 저장 중 오류가 나면 스키마 변경도 모두 취소한다', t => {
  const path = temporaryPath(t);
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE surveys (id TEXT PRIMARY KEY, team TEXT, channel TEXT, creator TEXT, created_at TEXT, definition TEXT);
    INSERT INTO surveys VALUES ('a','t','c','u','2026-01-01',NULL);
    CREATE TRIGGER stop BEFORE UPDATE ON surveys BEGIN SELECT RAISE(ABORT, 'stop'); END;
  `);
  assert.throws(() => openStore(path), /stop/);
  assert.deepEqual(db.prepare('PRAGMA table_info(surveys)').all().map(c => c.name),
    ['id', 'team', 'channel', 'creator', 'created_at', 'definition']);
  assert.equal(db.prepare('SELECT definition FROM surveys').get().definition, null);
  db.close();
});

test('현재 스키마에 양식 테이블을 반복해서 추가해도 게시 기록과 응답 버전이 보존된다', t => {
  const path = temporaryPath(t);
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE surveys (id TEXT PRIMARY KEY, team TEXT, channel TEXT, creator TEXT, created_at TEXT,
      definition TEXT, status TEXT, request_id TEXT, message_ts TEXT, published_at TEXT, closed INTEGER);
    CREATE TABLE responses (survey_id TEXT, respondent_key TEXT, answers TEXT, revision INTEGER, PRIMARY KEY(survey_id, respondent_key));
    INSERT INTO surveys VALUES ('a','t','c','u','2026-01-01','{}','published','r','1.2','2026-01-02',1);
    INSERT INTO responses VALUES ('a','k','[1]',3);
  `);
  db.close();
  for (let i = 0; i < 2; i++) {
    const store = openStore(path);
    assert.deepEqual(store.templates('t', 'u'), []);
    assert.equal(store.survey('a', 't').closed, 1);
    assert.equal(store.survey('a', 't').message_ts, '1.2');
    assert.deepEqual(store.response('a', 'k'), { answers: [1], revision: 3 });
    store.close();
  }
});
