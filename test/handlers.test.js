import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.js';
import { OTHER } from '../src/survey.js';
import { temporaryPath } from './temporary.js';

const input = value => ({ input: { value } });
const select = value => ({ input: { selected_option: { value } } });
const answer = value => ({ q0: { select0: { selected_option: { value } } }, other0: { text0: { value: '비공개 의견' } } });
const builder = (id = 'V', visibility = 'creator') => ({
  id, private_metadata: JSON.stringify({ team: 'T', channel: 'C', count: 1 }),
  state: { values: { title: input('점심 ' + id), question0: input('메뉴는?'), options0: input('가\n나'), type0: select('single'), visibility: select(visibility) } }
});

async function setup(t, path = ':memory:', publisher) {
  const { registerHandlers } = await import('../src/handlers.js');
  const store = openStore(path);
  t.after(() => store.close());
  const handlers = {}, actions = [], acks = [], posts = [], notes = [], views = [], updates = [], logs = [];
  const app = {
    event: (name, fn) => { handlers[name] = fn; },
    command: (name, fn) => { handlers[name] = fn; },
    action: (id, fn) => actions.push([id, fn]),
    view: (id, fn) => { handlers[id] = fn; },
    error: fn => { handlers.error = fn; }
  };
  const output = t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', line => logs.push(JSON.parse(line)));
  registerHandlers(app, store, 'secret', publisher);
  const client = {
    chat: {
      postMessage: async msg => { posts.push(msg); return { ok: true, channel: 'C', ts: '1.2' }; },
      postEphemeral: async msg => notes.push(msg.text),
      update: async msg => updates.push(msg)
    },
    views: { open: async args => views.push(args.view), update: async args => views.push(args.view) }
  };
  const ack = async data => acks.push(data);
  const body = { team: { id: 'T' }, channel: { id: 'C' }, user: { id: 'U' }, trigger_id: 'tr', message: { ts: '1.2' } };
  const command = (text, trigger_id = 'tr', respond = async msg => notes.push(msg.text), name = '/fintech-survey') =>
    handlers[name]({ command: { command: name, text, trigger_id, team_id: body.team.id, channel_id: body.channel.id, user_id: 'U' }, client, ack, respond });
  const submit = (view, name = 'builder_submit', user = 'U', confirm = ack) =>
    handlers[name]({ view, body: { team: body.team, user: { id: user }, view }, client, ack: confirm });
  const act = (id, value, values = {}, user = 'U', view, block_id, extra) => {
    const action = { action_id: id, block_id, value, ...extra };
    const matches = (pattern, s) => pattern instanceof RegExp ? pattern.test(s) : pattern === s;
    const found = actions.filter(([key]) => key.action_id ? matches(key.action_id, id) && matches(key.block_id, block_id) : matches(key, id));
    assert.equal(found.length, 1, id);
    return found[0][1]({ client, ack, action, body: { ...body, user: { id: user }, actions: [action], state: { values }, view } });
  };
  const save = async (view, user = 'U') => {
    let response;
    await submit(view, 'builder_submit', user, async data => { acks.push(data); response = data; });
    assert.equal(response?.view?.callback_id, 'template_publish');
    return { ...response.view, id: view.id };
  };
  const publish = (view, user = 'U', confirm = ack) => submit(view, 'template_publish', user, confirm);
  const post = async view => publish(await save(view));
  const click = (view, action, user = 'U') => {
    const control = view.blocks.flatMap(b => b.elements ?? [b.accessory]).find(e => e?.action_id === action);
    assert.ok(control, action);
    return act(action, control.value, {}, user, view);
  };
  const savedPreview = async id => {
    await save(builder(id));
    await command('게시', id);
    await click(views.at(-1), 'template_pick');
    return { ...views.at(-1), id };
  };
  const list = () => store.list('T', 'C', 'U');
  return { save, publish, post, click, savedPreview, store, client, body, handlers, posts, notes, views, updates, acks, logs, output, list, command, submit, act };
}

test('앱 홈에서만 화면을 열어 본 사용자에게 일반 클라이언트로 게시한다', async t => {
  const h = await setup(t, ':memory:', { views: { publish: assert.fail } });
  h.client.views.publish = t.mock.fn(async () => ({ ok: true }));
  const open = tab => h.handlers.app_home_opened({ event: { tab, user: 'UHOME' }, client: h.client });
  await open('messages');
  await open('about');
  await open(undefined);
  assert.equal(h.client.views.publish.mock.callCount(), 0);
  await open('home');
  const { homeView } = await import('../src/home.js');
  assert.equal(h.client.views.publish.mock.callCount(), 1);
  assert.deepEqual(h.client.views.publish.mock.calls[0].arguments, [{ user_id: 'UHOME', view: homeView() }]);
  assert.deepEqual(h.logs, []);
});

test('홈 게시 실패는 오류 코드만 기록하고 다음 홈 열기를 처리한다', async t => {
  const h = await setup(t);
  const detail = { error: 'internal_error', token: 'xoxb-secret', user: 'UHOME', view: { text: '비공개 응답' } };
  h.client.views.publish = t.mock.fn(async () => ({ ok: true }));
  h.client.views.publish.mock.mockImplementationOnce(async () => { throw { data: detail }; });
  const open = () => h.handlers.app_home_opened({ event: { tab: 'home', user: 'UHOME' }, client: h.client });
  await assert.doesNotReject(open);
  await assert.doesNotReject(open);
  assert.equal(h.client.views.publish.mock.callCount(), 2);
  assert.equal(h.logs.length, 1);
  const { timestamp, ...log } = h.logs[0];
  assert.ok(Number.isFinite(Date.parse(timestamp)));
  assert.deepEqual(log, { operation: 'home_publish', code: 'internal_error' });
});

test('선택·입력 동작은 즉시 한 번씩 확인하고 DB와 Slack에 쓰지 않는다', async t => {
  const h = await setup(t);
  for (const name of ['save', 'update', 'survey']) t.mock.method(h.store, name, assert.fail);
  for (let i = 0; i < 10; i++) {
    for (const prefix of ['select', 'text']) {
      const n = h.acks.length;
      const done = h.act(prefix + i);
      assert.equal(h.acks.length, n + 1);
      await done;
    }
  }
  assert.deepEqual([...h.posts, ...h.notes, ...h.updates], []);
});

test('목록과 저장 직후의 양식은 각각 같은 요청으로 한 번만 게시하며 실패 건은 목록에 없다', async t => {
  const h = await setup(t);
  const listed = await h.savedPreview('saved'), custom = await h.save(builder());
  await Promise.all([h.publish(listed), h.publish(listed), h.publish(custom), h.publish(custom)]);
  assert.equal(h.posts.length, 2);
  assert.equal(h.list().length, 2);
  assert.ok(h.list().every(s => s.definition && s.message_ts === '1.2'));
  h.client.chat.postMessage = async () => { throw { data: { error: 'not_in_channel' } }; };
  await h.publish(await h.savedPreview('second'));
  await h.post(builder('V2'));
  assert.match(JSON.stringify(h.views.at(-1)), /초대/);
  assert.equal(h.list().length, 2);
  await h.command('results');
  assert.match(JSON.stringify(h.views.at(-1)), /점심 V/);
  assert.doesNotMatch(JSON.stringify(h.views.at(-1)), /점심 V2/);
});

test('게시 결과 불명, 접수 실패, 알림 오류를 구분하고 비밀값을 기록하지 않는다', async t => {
  const h = await setup(t);
  const fail = async () => { throw { code: 'ETIMEDOUT', message: '비공개 의견', response_url: 'secret', data: { error: 'xoxb-token' } }; };
  await h.post(builder('good'));
  t.mock.method(h.client.chat, 'postEphemeral', fail);
  await h.command('unknown', 'tr', fail);
  assert.equal(h.list().length, 1);
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].operation, 'notify');
  await assert.rejects(h.publish(await h.save(builder()), 'U', fail));
  assert.equal(h.posts.length, 1);
  const post = t.mock.fn(fail);
  h.client.chat.postMessage = post;
  const preview = await h.savedPreview('bad');
  await h.publish(preview);
  assert.match(JSON.stringify(h.views.at(-1)), /확인/);
  await h.publish(preview);
  assert.equal(post.mock.callCount(), 1);
  assert.equal(h.list().length, 1);
  assert.ok(h.logs.every(log => log.operation && log.code));
  assert.doesNotMatch(JSON.stringify(h.logs), /비공개|secret|xoxb|response_url/);
});

test('생성 명령을 확인한 뒤 창을 한 번 열고 성공 시각과 작업, 소요 시간만 기록한다', async t => {
  const h = await setup(t);
  const open = t.mock.method(h.client.views, 'open', async () => {
    assert.equal(h.acks.length, 1);
    return { ok: true, view: { id: '비공개' } };
  });
  await h.command('생성', '한 번만', undefined, '/설문조사');
  assert.equal(h.acks.length, 1);
  assert.equal(open.mock.callCount(), 1);
  assert.equal(open.mock.calls[0].arguments[0].trigger_id, '한 번만');
  assert.equal(h.output.mock.callCount(), 1);
  const args = h.output.mock.calls[0].arguments;
  assert.equal(args.length, 1);
  const { timestamp, durationMs, ...rest } = JSON.parse(args[0]);
  assert.ok(Number.isFinite(Date.parse(timestamp)));
  assert.ok(Number.isInteger(durationMs) && durationMs >= 0);
  assert.deepEqual(rest, { operation: 'builder_open' });
});

test('명령과 작성 화면에서 선택 방식 전환, 문항 추가 후 입력을 유지한다', async t => {
  const h = await setup(t);
  for (const text of ['', 'create']) await h.command(text);
  assert.deepEqual(h.views.map(v => v.callback_id), ['builder_submit', 'builder_submit']);
  await h.command('unknown');
  assert.match(h.notes.at(-1), /생성.*결과.*게시/);
  const view = builder('V', 'all');
  view.state.values.name = input('내 양식');
  view.state.values.type0 = select('multiple');
  await h.act('input', null, {}, 'U', view, 'type0');
  assert.ok(h.views.at(-1).blocks.some(b => b.block_id === 'max0'));
  view.state.values.max0 = input('2');
  await h.act('builder_add', null, {}, 'U', view);
  const block = id => h.views.at(-1).blocks.find(b => b.block_id === id);
  assert.equal(block('name').element.initial_value, '내 양식');
  assert.equal(block('title').element.initial_value, '점심 V');
  assert.equal(block('max0').element.initial_value, '2');
  assert.equal(block('visibility').element.initial_option.value, 'all');
  assert.ok(block('question1'));
});

test('이전 메시지 버튼과 상태, 버전 없는 수정 모달은 동작하고 재전송은 최신 응답을 보호한다', async t => {
  const h = await setup(t);
  const definition = { title: '기존 설문', visibility: 'creator', questions: Array.from({ length: 5 }, (_, i) => ({
    q: 'Q' + (i + 1) + '. 기존 질문', o: ['가', '나', '다'], multiple: i !== 3, other: true
  })) };
  h.store.create({ id: 'old', team: 'T', creator: 'U', channel: 'C', definition }, 'old');
  h.store.publish('old', 'C', null);
  const values = {};
  for (let i = 0; i < 5; i++) values['q' + i] = { ['select' + i]: i === 3 ? { selected_option: { value: '0' } } : { selected_options: [{ value: '0' }] } };
  values.q0.select0.selected_options = [{ value: OTHER }];
  values.other0 = { text0: { value: '비공개 의견' } };
  await h.act('form_submit', 'old', values);
  assert.equal(h.list()[0].message_ts, '1.2');
  assert.equal(h.updates[0].ts, '1.2');
  assert.match(JSON.stringify(h.updates[0]), /1명/);
  await h.act('survey_results', 'old');
  assert.match(JSON.stringify(h.views.at(-1)), /비공개 의견/);
  await h.act('form_mine', 'old');
  const stale = h.views.at(-1);
  assert.equal(JSON.parse(stale.private_metadata).revision, 1);
  const edit = (view, value) => h.submit({ ...view, state: { values: { ...values, q0: { select0: { selected_options: [{ value }] } } } } }, 'response_save');
  await edit({ private_metadata: 'old' }, '1');
  assert.match(h.notes.at(-1), /수정/);
  await edit(stale, '0');
  assert.match(h.acks.at(-1).errors.q0, /다시/);
  await h.act('form_mine', 'old');
  await edit(h.views.at(-1), '2');
  await edit({ private_metadata: 'old' }, '0');
  assert.deepEqual(h.store.responses('old')[0][0].values, ['2']);
});

test('제출 오류는 한 창에 일반 텍스트로 줄을 나눠 표시하고 저장하지 않는다', async t => {
  const h = await setup(t);
  const question = { q: '*질문* <!here>', o: ['가', '나'], multiple: true, max: 1, other: true };
  const definition = { title: '설문', questions: Array(10).fill(question) };
  h.store.create({ id: 'many', team: 'T', creator: 'U', channel: 'C', definition }, 'many');
  h.store.publish('many', 'C', '1.2');
  const values = {}, lines = [];
  for (let i = 0; i < 10; i++) {
    values['q' + i] = { ['select' + i]: { selected_options: [{ value: '0' }, { value: OTHER }] } };
    lines.push('Q' + (i + 1) + '에서 최대 1개까지 고를 수 있습니다. 지금 2개를 골랐습니다.',
      'Q' + (i + 1) + '의 기타 의견을 입력해 주세요.');
  }
  const open = t.mock.method(h.client.views, 'open');
  await h.act('form_submit', 'many', values);
  assert.equal(open.mock.callCount(), 1);
  const { trigger_id, view } = open.mock.calls[0].arguments[0];
  assert.equal(trigger_id, h.body.trigger_id);
  assert.equal(view.type, 'modal');
  assert.equal(view.submit, undefined);
  assert.deepEqual(view.blocks, [{ type: 'section', text: { type: 'plain_text', text: lines.join('\n') } }]);
  assert.ok(view.blocks[0].text.text.length <= 3000);
  assert.deepEqual(h.notes, []);
  assert.equal(h.store.count('many'), 0);
});

test('제출 안내 창이 실패하면 원래 오류를 제출자에게만 한 번 보낸다', async t => {
  const h = await setup(t);
  await h.post(builder());
  const { id } = h.list()[0];
  const send = t.mock.method(h.client.chat, 'postEphemeral');
  const rejected = { ok: false, error: 'expired_trigger_id' };
  const open = t.mock.method(h.client.views, 'open', async () => rejected);
  open.mock.mockImplementationOnce(async () => { throw { data: rejected }; });
  for (const user of ['guest', 'U']) await h.act('form_submit', id, {}, user);
  assert.equal(open.mock.callCount(), 2);
  assert.deepEqual(send.mock.calls.map(c => c.arguments[0]), ['guest', 'U'].map(user => ({
    channel: 'C', user, text: '질문에 답해 주세요.'
  })));
  assert.deepEqual(h.logs.map(l => l.code), ['expired_trigger_id', 'expired_trigger_id']);
});

test('저장 직전에 마감되고 안내 창까지 실패해도 마감 문구를 보내고 메시지를 갱신한다', async t => {
  const h = await setup(t);
  await h.post(builder());
  const { id } = h.list()[0];
  t.mock.method(h.store, 'save', () => {
    h.store.setClosed(id, 'T', 'U', true);
    return false;
  });
  const open = t.mock.method(h.client.views, 'open', async () => { throw { code: 'ETIMEDOUT' }; });
  await h.act('form_submit', id, answer('0'));
  assert.equal(open.mock.callCount(), 1);
  assert.deepEqual(h.notes, ['마감된 설문입니다. 응답을 제출하거나 수정할 수 없습니다.']);
  assert.equal(h.updates.length, 1);
  assert.match(h.updates[0].text, /마감/);
});

test('채널의 조회 버튼은 마감된 설문만 갱신하고 마감된 제출은 한 번만 갱신한다', async t => {
  const h = await setup(t);
  await h.post(builder());
  const { id, message_ts } = h.list()[0];
  assert.equal(message_ts, '1.2');
  await h.act('form_submit', id, answer('0'));
  const update = t.mock.method(h.client.chat, 'update');
  for (const action of ['form_mine', 'survey_results']) await h.act(action, id);
  assert.equal(update.mock.callCount(), 0);

  h.store.setClosed(id, 'T', 'U', true);
  for (const [action, title] of [
    ['form_mine', '내 응답 보기'], ['survey_results', '설문 응답 통계'], ['form_submit', '응답 제출 안내']
  ]) {
    const count = update.mock.callCount();
    await h.act(action, id);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(update.mock.callCount(), count + 1, action);
    assert.equal(update.mock.calls[count].arguments[0].ts, message_ts);
    assert.equal(h.views.at(-1).title.text, title);
  }

  const count = update.mock.callCount(), views = h.views.length;
  await h.act('survey_results', id, {}, 'guest');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(update.mock.callCount(), count + 1);
  assert.equal(h.views.length, views);
  assert.equal(h.notes.at(-1), '결과는 설문을 만든 사람만 볼 수 있습니다.');
});

test('마감 메시지 갱신을 기다리지 않고 결과 창을 열며 갱신 실패도 별도로 처리한다', async t => {
  const h = await setup(t);
  await h.post(builder());
  const { id } = h.list()[0];
  h.store.setClosed(id, 'T', 'U', true);
  const finish = Promise.withResolvers();
  const update = t.mock.method(h.client.chat, 'update', async () => {
    await finish.promise;
    throw { code: 'ETIMEDOUT' };
  });
  const click = h.act('survey_results', id);
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(update.mock.callCount(), 1);
    assert.equal(h.views.at(-1).title.text, '설문 응답 통계');
  } finally {
    finish.resolve();
    await click;
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.logs.map(l => [l.operation, l.code]), [['refresh', 'ETIMEDOUT']]);
  assert.deepEqual(h.notes, []);
});

test('제출 완료 안내는 메시지에서 바꾼 답이 저장되지 않는다는 점과 수정 방법을 알린다', async t => {
  const h = await setup(t);
  await h.post(builder());
  await h.act('form_submit', h.list()[0].id, answer('0'));
  assert.match(h.notes.at(-1), /제출했습니다.*메시지에서.*저장되지 않.*내 응답 보기·수정/);
});

test('공개 집계에도 의견과 마감 권한은 만든 사람만 가지며 마감 전 연 창으로 저장할 수 없다', async t => {
  const h = await setup(t);
  const view = builder('public', 'all');
  view.state.values.other0 = { input: { selected_options: [{ value: 'yes' }] } };
  await h.post(view);
  const { id } = h.list()[0];
  await h.act('form_submit', id, answer(OTHER), 'guest');
  await h.act('form_mine', id, {}, 'guest');
  const edit = h.views.at(-1);
  await h.act('survey_results', id, {}, 'guest');
  assert.match(JSON.stringify(h.views.at(-1)), /1표/);
  assert.doesNotMatch(JSON.stringify(h.views.at(-1)), /비공개 의견|survey_close/);
  await h.act('survey_results', id);
  const result = h.views.at(-1);
  assert.match(JSON.stringify(result), /비공개 의견/);
  await h.act('survey_close', id, {}, 'guest', result);
  assert.equal(h.list()[0].closed, 0);
  await h.act('survey_close', id, {}, 'U', result);
  assert.equal(h.list()[0].closed, 1);
  const closed = JSON.stringify(h.updates.at(-1));
  assert.doesNotMatch(closed, /form_submit|select0/);
  assert.doesNotMatch(closed, /비공개 의견|1표|100%/);
  assert.match(closed, /마감.*form_mine.*survey_results/);
  const n = h.updates.length, closedView = h.views.at(-1);
  await h.act('form_submit', id, answer('1'));
  assert.match(h.views.at(-1).blocks[0].text.text, /마감된 설문/);
  assert.equal(h.updates.length, n + 1);
  await h.submit({ ...edit, state: { values: answer('0') } }, 'response_save', 'guest');
  assert.match(h.acks.at(-1).errors.q0, /마감/);
  assert.equal(h.store.responses(id).length, 1);
  assert.equal(h.store.responses(id)[0][0].other, '비공개 의견');
  await h.act('survey_reopen', id, {}, 'U', closedView);
  assert.equal(h.list()[0].closed, 0);
  assert.equal(h.updates.at(-1).blocks.find(b => b.block_id === 'q0').element.type, 'radio_buttons');
  assert.equal(h.updates.at(-1).blocks.find(b => b.block_id === 'other0').element.type, 'plain_text_input');
  assert.match(JSON.stringify(h.updates.at(-1)), /form_submit/);
});

test('비공개 통계 접근을 제한하고 메시지 갱신 실패와 중복 제출은 저장 결과에 영향을 주지 않는다', async t => {
  const h = await setup(t);
  await h.post(builder());
  const { id } = h.list()[0];
  assert.doesNotMatch(JSON.stringify(h.posts[0]), /기타|Q1\./);
  await h.act('survey_results', id, {}, 'guest');
  h.body.channel.id = 'other';
  await h.act('survey_results', id);
  assert.equal(h.views.length, 1);
  assert.doesNotMatch(JSON.stringify(h.views), /설문 응답 통계/);
  h.body.channel.id = 'C';
  h.client.chat.update = async () => { throw new Error('secret'); };
  await h.act('form_submit', id, answer('0'));
  assert.match(h.notes.at(-1), /제출했습니다/);
  await h.act('form_submit', id, answer('1'));
  assert.match(h.views.at(-1).blocks[0].text.text, /이미 제출/);
  assert.deepEqual(h.store.responses(id), [[{ values: ['0'] }]]);
});

test('SQLite 잠금 중에도 작성·제출·수정은 각각 3초 내 확인과 재시도 안내를 받는다', async t => {
  const file = temporaryPath(t);
  const h = await setup(t, file);
  await h.post(builder());
  const { id } = h.list()[0];
  await h.act('form_submit', id, answer('0'));
  await h.act('form_mine', id);
  const db = new DatabaseSync(file);
  db.exec('BEGIN IMMEDIATE');
  try {
    const start = performance.now(), n = h.acks.length;
    await h.submit(builder('locked'));
    assert.match(h.acks.at(-1).errors.title, /다시/);
    await h.act('form_submit', id, answer('1'), 'guest');
    assert.match(h.notes.at(-1), /다시/);
    await h.submit({ ...h.views.at(-1), state: { values: answer('1') } }, 'response_save');
    assert.match(h.acks.at(-1).errors.q0, /다시/);
    assert.equal(h.acks.length, n + 3);
    assert.ok(performance.now() - start < 3000);
    assert.equal(h.posts.length, 1);
    assert.deepEqual(h.store.responses(id), [[{ values: ['0'] }]]);
  } finally { db.close(); }
});

test('두 명령으로 같은 화면을 열고 입력한 명령으로 사용법을 안내한다', async t => {
  const h = await setup(t);
  for (const name of ['/fintech-survey', '/설문조사']) {
    await h.command('', name, undefined, name);
    assert.equal(h.views.at(-1).callback_id, 'builder_submit');
    await h.command('잘못된 인자', name, undefined, name);
    for (const sub of ['생성', '결과', '게시']) assert.ok(h.notes.at(-1).includes(name + ' ' + sub));
    assert.doesNotMatch(h.notes.at(-1), /create|results|publish/);
  }
});

test('목록에서 이전 설문을 고를 수 있고 다른 사용자는 목록에서 결과를 열지 못한다', async t => {
  const h = await setup(t);
  for (let i = 0; i < 21; i++) await h.post(builder('설문' + i));
  await h.command('results');
  const first = h.views.at(-1);
  assert.match(first.blocks[0].text.text, /점심 설문20.*\n.*\d+:\d+.*진행 중/);
  await h.act('results_next', first.blocks.at(-1).elements[0].value, {}, 'U', first);
  const second = h.views.at(-1);
  const { value } = second.blocks[0].accessory;
  await h.act('results_select', value, {}, 'guest', second);
  assert.equal(h.views.at(-1), second);
  await h.act('results_select', value, {}, 'U', second);
  assert.equal(h.views.at(-1).blocks[0].text.text, '점심 설문0');
});

test('제출 갱신이 늦어져도 마감 갱신을 마지막으로 보내고 마감된 내 응답은 읽기 전용이다', async t => {
  const h = await setup(t);
  await h.post(builder());
  const { id } = h.list()[0];
  await h.act('survey_results', id);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  h.client.chat.update = async msg => {
    if (!h.updates.length) {
      started.resolve();
      await finish.promise;
    }
    h.updates.push(msg);
  };
  t.mock.method(h.client.chat, 'update');
  const submit = h.act('form_submit', id, answer('0'));
  await started.promise;
  const close = h.act('survey_close', id, {}, 'U', h.views.at(-1));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.list()[0].closed, 1);
  assert.equal(h.client.chat.update.mock.callCount(), 1);
  finish.resolve();
  await Promise.all([submit, close]);
  assert.match(h.updates.at(-1).text, /마감/);
  await h.act('form_mine', id);
  const view = h.views.at(-1);
  assert.equal(view.submit, undefined);
  assert.equal(view.blocks.some(b => b.type === 'input'), false);
  assert.match(JSON.stringify(view), /가/);
});

test('명확한 게시 거절은 실패, 결과 불명과 게시 정보 기록 실패는 대기 상태로 남긴다', async t => {
  const path = temporaryPath(t);
  const h = await setup(t, path);
  h.client.chat.postMessage = async () => ({ ok: false, error: 'not_in_channel' });
  await h.publish(await h.savedPreview('reject'));
  h.client.chat.postMessage = async () => { throw { code: 'slack_webapi_request_error' }; };
  await h.publish(await h.savedPreview('unknown'));
  h.client.chat.postMessage = async () => ({ ok: true, ts: '1.2', channel: 'C' });
  t.mock.method(h.store, 'publish', () => { throw new Error('secret'); });
  await h.publish(await h.savedPreview('record'));
  assert.match(JSON.stringify(h.views.at(-1)), /저장하지 못했습니다/);
  const db = new DatabaseSync(path);
  assert.deepEqual(db.prepare('SELECT status FROM surveys ORDER BY rowid').all().map(s => s.status), ['failed', 'pending', 'pending']);
  db.close();
  assert.deepEqual(h.list(), []);
});

test('한글, 분리형 한글, 영어 별칭으로 작성·게시·결과가 동작한다', async t => {
  const h = await setup(t);
  await h.save(builder('공통'));
  const korean = ['생성', '게시', '결과'];
  for (const [i, [create, publish, results]] of [korean, korean.map(s => s.normalize('NFD')), ['create', 'publish', 'results']].entries()) {
    const run = text => h.command(' ' + text + ' ', String(i), undefined, '/설문조사');
    await run(create);
    assert.equal(h.views.at(-1).callback_id, 'builder_submit');
    await run(publish);
    assert.equal(h.posts.length, i);
    await h.click(h.views.at(-1), 'template_pick');
    await h.publish({ ...h.views.at(-1), id: 'saved' + i });
    assert.equal(h.posts.length, i + 1);
    await run(results);
    assert.match(JSON.stringify(h.views.at(-1)), /점심 공통/);
  }
});

test('작성 방식 변경 액션의 최신 선택과 메시지 상태를 사용한다', async t => {
  const h = await setup(t);
  const view = builder();
  const values = view.state.values;
  delete view.state;
  await h.act('input', null, values, 'U', view, 'type0', { selected_option: { value: 'multiple' } });
  const blocks = h.views.at(-1).blocks;
  assert.equal(blocks.find(b => b.block_id === 'title').element.initial_value, '점심 V');
  assert.ok(blocks.some(b => b.block_id === 'max0'));
});

test('게시 정보 기록에 실패해도 같은 팀과 채널의 제출 버튼이 게시 상태와 응답을 복구한다', async t => {
  const h = await setup(t);
  t.mock.method(h.store, 'publish', () => { throw { code: 'ERR_SQLITE_ERROR', errcode: 10 }; });
  await h.post(builder());
  const id = h.posts[0].blocks.at(-1).elements[0].value;
  assert.deepEqual(h.list(), []);
  h.body.team.id = 'other';
  await h.act('form_submit', id, answer('0'));
  h.body.team.id = 'T';
  h.body.channel.id = 'other';
  await h.act('form_submit', id, answer('0'));
  h.body.channel.id = 'C';
  delete h.body.message;
  await h.act('form_submit', id, answer('0'));
  assert.deepEqual(h.list(), []);
  h.body.container = { message_ts: '1797511200.123456' };
  await h.act('form_submit', id, answer('1'));
  assert.equal(h.list()[0]?.message_ts, '1797511200.123456');
  assert.deepEqual(h.store.responses(id), [[{ values: ['1'] }]]);
  assert.equal(h.updates[0].ts, '1797511200.123456');
  assert.equal(h.posts.length, 1);
});

test('응답을 기다리는 중에도 결과 버튼으로 복구하며 늦은 게시 응답이 덮어쓰지 않는다', async t => {
  const h = await setup(t);
  const started = Promise.withResolvers(), done = Promise.withResolvers();
  h.client.chat.postMessage = msg => {
    started.resolve(msg.blocks.at(-1).elements[0].value);
    return done.promise;
  };
  const posting = h.post(builder());
  const id = await started.promise;
  await h.act('survey_results', id);
  done.resolve({ ok: true, channel: 'C', ts: '2.3' });
  await posting;
  assert.match(JSON.stringify(h.views), /점심 V/);
  assert.equal(h.list()[0].message_ts, '1.2');
});

test('내 응답 버튼은 전송 결과가 불명인 설문만 복구하고 게시 거절은 유지한다', async t => {
  const h = await setup(t);
  const ids = [];
  h.client.chat.postMessage = async msg => {
    ids.push(msg.blocks.at(-1).elements[0].value);
    if (ids.length === 1) throw { code: 'slack_webapi_request_error' };
    return { ok: false, error: 'not_in_channel' };
  };
  await h.post(builder('one'));
  await h.post(builder('two'));
  await h.act('form_mine', ids[0]);
  assert.match(h.notes.at(-1), /아직 제출/);
  await h.act('form_mine', ids[1]);
  assert.match(h.notes.at(-1), /찾을 수 없/);
  assert.deepEqual(h.list().map(row => row.id), [ids[0]]);
});

test('로그에 시각과 설문 ID, Slack 코드 또는 SQLite errcode만 남긴다', async t => {
  const h = await setup(t);
  h.client.chat.update = async () => { throw { data: { error: 'cant_update_message' }, message: '비공개 의견' }; };
  await h.post(builder());
  const { id } = h.list()[0];
  await h.act('form_submit', id, answer('0'));
  assert.equal(h.logs[0].code, 'cant_update_message');
  t.mock.method(h.store, 'save', () => { throw { errcode: 517, code: 'ERR_SQLITE_ERROR', message: '비공개 의견' }; });
  await h.act('form_submit', id, answer('1'), 'guest');
  assert.equal(h.logs[1].errcode, 517);
  for (const log of h.logs) {
    assert.equal(log.surveyId, id);
    assert.ok(Number.isFinite(Date.parse(log.timestamp)));
  }
  await h.handlers.error({ data: { error: 'xapp-FAKEAPP' }, code: 'xoxb-FAKEBOT', response_url: 'secret' });
  await h.handlers.error(new Error('비공개 의견 xapp-FAKEAPP'));
  assert.equal(h.logs.at(-1).code, 'unknown');
  assert.doesNotMatch(JSON.stringify(h.logs), /비공개|xapp|xoxb|secret|response_url/);
});

test('처리하지 못한 예외와 거부는 원문을 출력하지 않고 코드 1로 끝난다', async () => {
  const { spawnSync } = await import('node:child_process');
  for (const [event, trigger] of [['uncaughtException', 'setImmediate(() => { throw error; })'], ['unhandledRejection', 'Promise.reject(error)']]) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { registerFatalHandlers } from '${new URL('../src/handlers.js', import.meta.url)}';
      registerFatalHandlers();
      const error = Object.assign(new Error('xapp-FAKEAPP xoxb-FAKEBOT'), { code: 'slack_webapi_request_error' });
      ${trigger};
    `], { encoding: 'utf8' });
    assert.equal(child.status, 1);
    assert.doesNotMatch(child.stdout + child.stderr, /xapp|xoxb/);
    const log = JSON.parse(child.stderr);
    assert.equal(log.operation, event);
    assert.equal(log.code, 'slack_webapi_request_error');
  }
});

test('게시와 갱신을 전용 연결로 분리해 한도 초과가 창 열기를 막지 않는다', async t => {
  const postMessage = t.mock.fn(async () => ({ ok: true, channel: 'C', ts: '1.2' }));
  const update = t.mock.fn(async () => { throw { code: 'slack_webapi_rate_limited_error' }; });
  const h = await setup(t, ':memory:', { chat: { postMessage, update } });
  await h.publish(await h.savedPreview('saved'));
  await h.post(builder());
  assert.equal(postMessage.mock.callCount(), 2);
  assert.equal(h.posts.length, 0);
  assert.equal(h.notes.length, 0);
  const id = postMessage.mock.calls[1].arguments[0].blocks.at(-1).elements[0].value;
  await h.act('form_submit', id, answer('1'));
  assert.equal(h.updates.length, 0);
  assert.equal(update.mock.callCount(), 1);
  await h.command('생성');
  assert.equal(h.views.at(-1).callback_id, 'builder_submit');
  assert.equal(h.notes.length, 1);
});

test('미리보기 접수 실패 후 같은 창을 재제출하면 한 번만 게시한다', async t => {
  const h = await setup(t);
  const view = builder();
  view.state.values.title = input('바뀐 제목');
  const preview = await h.save(view);
  await assert.rejects(h.publish(preview, 'U', async () => { throw new Error('접수 실패'); }));
  await h.publish(preview);
  assert.equal(h.acks.at(-1)?.response_action, 'update');
  assert.match(JSON.stringify(h.acks.at(-1).view), /게시 중/);
  assert.match(JSON.stringify(h.views.at(-1)), /게시했습니다/);
  await h.publish(preview);
  assert.equal(h.posts.length, 1);
  assert.equal(JSON.parse(h.list()[0].definition).title, '바뀐 제목');
  assert.equal(h.notes.length, 0);
});

test('게시 결과 창에 앱 초대 안내와 한도 초과 안내를 구분하고 이전 해시를 쓰지 않는다', async t => {
  const h = await setup(t);
  const update = t.mock.method(h.client.views, 'update');
  h.client.chat.postMessage = async () => ({ ok: false, error: 'not_in_channel' });
  await h.post({ ...builder(), hash: 'old' });
  assert.match(JSON.stringify(h.views.at(-1) ?? {}), /초대/);
  assert.equal(update.mock.calls[0].arguments[0].hash, undefined);
  assert.equal(update.mock.calls[0].arguments[0].view_id, 'V');
  h.client.chat.postMessage = async () => { throw { code: 'slack_webapi_rate_limited_error' }; };
  await h.post(builder('V2'));
  assert.match(JSON.stringify(h.views.at(-1)), /잠시 후 다시 시도/);
  assert.equal(h.notes.length, 0);
});

test('내부 오류는 게시 대기로 남고 미게시 설문은 조회와 저장이 막힌다', async t => {
  const h = await setup(t);
  for (const error of ['fatal_error', 'internal_error', 'not_in_channel']) {
    let id;
    h.client.chat.postMessage = async msg => {
      id = msg.blocks.at(-1).elements[0].value;
      return { ok: false, error };
    };
    await h.post(builder(error));
    assert.equal(h.store.survey(id, 'T'), undefined);
    assert.equal(h.store.save(id, 'key', []), false);
    assert.equal(h.list().some(s => s.id === id), false);
    await h.act('survey_results', id);
    assert.equal(!!h.store.survey(id, 'T'), error !== 'not_in_channel');
  }
});

test('창 열기와 갱신 실패는 작업을 구별해 기록하고 한 번씩 재시도를 안내한다', async t => {
  const h = await setup(t);
  h.client.views.open = async () => { throw { data: { error: 'expired_trigger_id' } }; };
  h.client.views.update = async () => { throw { data: { error: 'hash_conflict' } }; };
  await h.command('생성');
  await h.act('builder_add', null, {}, 'U', builder());
  await h.post(builder());
  await h.act('survey_results', h.list()[0].id);
  assert.equal(h.output.mock.callCount(), 0);
  assert.equal(h.notes.length, 4);
  assert.ok(h.notes.every(s => s.includes('다시 눌러 주세요')));
  assert.equal(new Set(h.logs.map(l => l.operation)).size, 4);
  assert.equal(h.logs.at(-1).surveyId, h.list()[0].id);
});

test('저장은 읽기 전용 미리보기만 열고 중복 저장과 중복 게시를 막는다', async t => {
  const h = await setup(t);
  await h.command('생성');
  assert.equal(h.views.at(-1).submit.text, '양식 저장');
  const view = builder('saved', 'all');
  view.state.values.other0 = { input: { selected_options: [{ value: 'yes' }] } };
  const preview = await h.save(view);
  await h.save(view);
  assert.equal(h.posts.length, 0);
  assert.equal(h.store.templates('T', 'U').length, 1);
  assert.equal(preview.submit.text, '채널에 게시');
  assert.ok(!preview.blocks.some(b => b.type === 'input'));
  assert.match(JSON.stringify(preview), /점심 saved/);
  assert.match(JSON.stringify(preview), /<#C>/);
  assert.match(JSON.stringify(preview), /모두/);
  assert.match(JSON.stringify(preview), /메뉴는.*하나만 선택.*가.*나.*기타/);
  assert.doesNotMatch(JSON.stringify(preview), /목록으로/);
  await Promise.all([h.publish(preview), h.publish(preview)]);
  assert.equal(h.posts.length, 1);
  assert.equal(h.list().length, 1);
});

test('게시 목록은 내 양식만 표시하며 선택과 목록 복귀는 게시하지 않는다', async t => {
  const h = await setup(t);
  for (let i = 0; i < 21; i++) await h.save(builder('A' + i));
  await h.save(builder('남의 양식'), 'guest');
  await h.command('게시');
  const first = h.views.at(-1);
  assert.doesNotMatch(JSON.stringify(first), /기본 양식/);
  assert.match(first.blocks[0].text.text, /점심 A20.*1문항/s);
  assert.doesNotMatch(JSON.stringify(first), /남의 양식/);
  await h.click(first, 'template_next');
  const second = h.views.at(-1);
  assert.match(JSON.stringify(second), /점심 A0/);
  await h.click(second, 'template_prev');
  await h.click(h.views.at(-1), 'template_pick');
  const preview = h.views.at(-1);
  assert.match(JSON.stringify(preview), /template_edit.*template_delete/);
  await h.click(preview, 'template_back');
  assert.equal(h.posts.length, 0);
  await h.publish({ ...preview, id: 'listed' });
  assert.match(h.posts[0].text, /점심 A20/);
  h.body.channel.id = 'other';
  await h.command('publish');
  const list = h.views.at(-1);
  await h.act('template_pick', list.blocks[0].accessory.value, {}, 'U', list);
  await h.publish({ ...h.views.at(-1), id: 'custom' });
  assert.equal(h.posts[1].channel, 'other');
  assert.match(h.posts[1].text, /점심 A20/);
});

test('양식 수정과 삭제는 이전 미리보기의 게시와 수정을 막고 과거 응답을 보존한다', async t => {
  const h = await setup(t);
  const old = await h.save(builder('V1'));
  await h.publish(old);
  const { id, definition } = h.list()[0];
  await h.act('form_submit', id, answer('1'));
  await h.click(old, 'template_edit');
  const edit = h.views.at(-1);
  const values = builder().state.values;
  const meta = JSON.parse(edit.private_metadata);
  const two = { ...edit, id: 'edit', private_metadata: JSON.stringify({ ...meta, count: 2 }), state: { values: {
    ...values, question1: input('음료는?'), options1: input('커피\n차'), type1: select('multiple'), max1: input('1'),
    other1: { input: { selected_options: [{ value: 'yes' }] } }
  } } };
  await assert.rejects(h.submit(two, 'builder_submit', 'U', async () => { throw new Error('접수 실패'); }));
  const updated = await h.save(two);
  assert.equal(h.store.templates('T', 'U')[0].revision, 2);
  await h.submit({ ...two, state: { values: { ...two.state.values, title: input('충돌') } } });
  assert.match(h.acks.at(-1).errors.title, /변경|최신/);
  await h.publish({ ...old, id: 'stale' });
  assert.match(JSON.stringify(h.acks.at(-1).view), /음료는/);
  assert.equal(h.posts.length, 1);
  await h.click(updated, 'template_edit');
  const second = h.views.at(-1);
  const block = key => second.blocks.find(b => b.block_id === key).element;
  assert.equal(block('question0').initial_value, '메뉴는?');
  assert.equal(block('question1').initial_value, '음료는?');
  assert.equal(block('options1').initial_value, '커피\n차');
  assert.equal(block('max1').initial_value, '1');
  assert.equal(block('other1').initial_options.length, 1);
  const next = await h.save({ ...second, id: 'single', private_metadata: JSON.stringify({
    ...JSON.parse(second.private_metadata), count: 1
  }), state: { values } });
  assert.doesNotMatch(JSON.stringify(next), /Q1\./);
  const del = next.blocks.at(-1).elements.find(b => b.action_id === 'template_delete');
  assert.ok(del.confirm);
  await h.click(next, 'template_delete');
  assert.equal(h.store.templates('T', 'U').length, 0);
  await h.publish({ ...next, id: 'deleted' });
  assert.match(JSON.stringify(h.acks.at(-1).view), /삭제/);
  assert.equal(h.posts.length, 1);
  assert.equal(h.list()[0].definition, definition);
  assert.deepEqual(h.store.responses(id), [[{ values: ['1'] }]]);
});

test('팀과 만든 사람이 다르면 양식 ID와 메타데이터를 알아도 조회·수정·삭제·게시할 수 없다', async t => {
  const h = await setup(t);
  const preview = await h.save(builder('개인'));
  const meta = JSON.parse(preview.private_metadata);
  for (const [team, user] of [['T', 'guest'], ['other', 'U']]) {
    h.body.team.id = team;
    const forged = { ...preview, private_metadata: JSON.stringify({ ...meta, team, creator: user }) };
    const n = h.views.length;
    for (const action of ['template_pick', 'template_edit', 'template_delete']) await h.act(action, meta.templateId, {}, user, forged);
    await h.submit({ ...builder('변조'), private_metadata: JSON.stringify({ ...meta, team, count: 1 }) }, 'builder_submit', user);
    await h.publish(forged, user);
    assert.doesNotMatch(JSON.stringify([...h.views.slice(n), ...h.acks.slice(-2)]), /점심 개인/);
  }
  assert.equal(h.posts.length, 0);
  assert.equal(h.store.templates('T', 'U')[0].revision, 1);
});

test('최대 구성 미리보기는 Slack 한도 안에서 모든 질문과 규칙을 표시한다', async t => {
  const h = await setup(t);
  const view = builder('max');
  view.private_metadata = JSON.stringify({ team: 'T', channel: 'C', count: 10 });
  for (let i = 0; i < 10; i++) {
    const state = view.state.values;
    state['question' + i] = input('질'.repeat(199) + i);
    state['options' + i] = input(Array.from({ length: 9 }, (_, j) => '가'.repeat(74) + j).join('\n'));
    state['type' + i] = select('multiple');
    state['max' + i] = input('2');
    state['other' + i] = { input: { selected_options: [{ value: 'yes' }] } };
  }
  const preview = await h.save(view);
  assert.ok(preview.blocks.length <= 100 && preview.private_metadata.length <= 3000);
  assert.ok(preview.blocks.every(b => !b.text || b.text.text.length <= 3000));
  assert.equal(JSON.stringify(preview).match(/복수 선택 · 최대 2개/g).length, 10);
  assert.match(JSON.stringify(preview), /Q10\./);
});

test('잠금 중 저장 오류는 입력 옆에 표시하고 게시 오류는 미리보기에서 재시도한다', async t => {
  const path = temporaryPath(t);
  const h = await setup(t, path);
  const preview = await h.save(builder());
  const db = new DatabaseSync(path);
  db.exec('BEGIN IMMEDIATE');
  try {
    const start = performance.now();
    await h.submit(builder('blocked'));
    assert.match(h.acks.at(-1).errors.title, /다시/);
    await h.publish(preview);
    assert.match(JSON.stringify(h.acks.at(-1).view), /다시/);
    assert.ok(performance.now() - start < 3000);
    assert.equal(h.posts.length, 0);
  } finally { db.close(); }
});

test('다시 저장한 양식은 목록 맨 위로 올라가며 문항 번호를 한 번만 붙인다', async t => {
  const h = await setup(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const first = await h.save(builder('처음'));
  now++;
  await h.save(builder('다음'));
  await h.click(first, 'template_edit');
  const edit = h.views.at(-1);
  assert.equal(edit.blocks.find(b => b.block_id === 'question0').element.initial_value, '메뉴는?');
  const view = builder('수정');
  view.private_metadata = JSON.stringify({ ...JSON.parse(edit.private_metadata), count: 2 });
  Object.assign(view.state.values, { question1: input('후식은?'), options1: input('과일\n과자') });
  const preview = await h.save(view);
  assert.match(JSON.stringify(preview), /Q1\. 메뉴는\?.*Q2\. 후식은\?/);
  await h.command('게시');
  assert.match(h.views.at(-1).blocks[0].text.text, /점심 수정.*2문항/);
});

test('게시 직전에 삭제된 양식은 설문으로 복사되지 않는다', async t => {
  const h = await setup(t);
  const preview = await h.save(builder());
  const create = h.store.create;
  t.mock.method(h.store, 'create', (survey, ...args) => {
    h.store.deleteTemplate(survey.templateId, survey.team, survey.creator, survey.revision);
    return create(survey, ...args);
  });
  await h.publish(preview);
  assert.match(JSON.stringify(h.acks.at(-1).view), /삭제/);
  assert.equal(h.posts.length, 0);
  assert.equal(h.list().length, 0);
});

test('개인 목록이 비었거나 마지막 양식을 삭제하면 실제 입력한 명령으로 생성을 안내한다', async t => {
  const h = await setup(t);
  for (const name of ['/설문조사', '/fintech-survey']) {
    await h.command('게시', 'tr', undefined, name);
    const empty = h.views.at(-1);
    assert.match(JSON.stringify(empty), /저장한 양식이 없습니다/);
    assert.ok(empty.blocks[0].text.text.includes(name + ' 생성'));
    await h.save(builder(name));
    await h.command('게시', 'tr', undefined, name);
    await h.click(h.views.at(-1), 'template_pick');
    await h.click(h.views.at(-1), 'template_delete');
    assert.ok(h.views.at(-1).blocks[0].text.text.includes(name + ' 생성'));
  }
});

test('이전 공용 양식 ID로 미리보거나 게시할 수 없다', async t => {
  const h = await setup(t);
  const { DEFAULT_SURVEY } = await import('../src/survey.js');
  const { createHash } = await import('node:crypto');
  const revision = createHash('sha256').update(JSON.stringify(DEFAULT_SURVEY)).digest('hex');
  await h.command('게시');
  await h.act('template_pick', 'default', {}, 'U', h.views.at(-1));
  assert.doesNotMatch(JSON.stringify(h.views.at(-1)), /팀 점심 모임 설문/);
  await h.publish({ id: 'old', private_metadata: JSON.stringify({ team: 'T', channel: 'C', templateId: 'default', revision }) });
  assert.equal(h.posts.length, 0);
});

test('개인 이름만 수정해도 버전이 오르며 게시·결과·알림·응답에는 제목만 사용한다', async t => {
  const h = await setup(t);
  const view = builder('V', 'all');
  view.state.values.name = input('개인용 식별자');
  const preview = await h.save(view);
  assert.match(JSON.stringify(preview), /개인용 식별자/);
  assert.match(JSON.stringify(preview), /점심 V/);
  await h.command('게시');
  const list = h.views.at(-1);
  assert.match(list.blocks[0].text.text, /개인용 식별자/);
  assert.match(JSON.stringify(list), /점심 V/);
  await h.click(preview, 'template_edit');
  const edit = h.views.at(-1);
  assert.equal(edit.blocks.find(b => b.block_id === 'name').element.initial_value, '개인용 식별자');
  view.state.values.name = input('바꾼 개인용 식별자');
  const next = await h.save({ ...edit, id: 'edit', state: view.state });
  assert.equal(h.store.templates('T', 'U')[0].revision, 2);
  assert.match(JSON.stringify(next), /바꾼 개인용 식별자/);
  await h.publish(next);
  const survey = h.list()[0];
  await h.act('form_submit', survey.id, answer('1'), 'guest');
  await h.act('form_mine', survey.id, {}, 'guest');
  await h.act('survey_results', survey.id, {}, 'guest');
  await h.act('survey_results', survey.id);
  await h.command('결과');
  assert.match(h.posts[0].text, /점심 V/);
  assert.doesNotMatch(JSON.stringify([survey, h.posts, h.updates, h.notes, h.views.slice(-4)]), /개인용 식별자/);
});

test('이름은 선택 입력 50자이며 비우면 100자 제목도 그대로 저장하고 수정할 수 있다', async t => {
  const h = await setup(t);
  await h.command('생성');
  const first = h.views.at(-1).blocks.find(b => b.type === 'input');
  assert.equal(first.block_id, 'name');
  assert.equal(first.optional, true);
  assert.equal(first.element.max_length, 50);
  const view = builder();
  view.state.values.name = input('가'.repeat(51));
  await h.submit(view);
  assert.match(h.acks.at(-1).errors.name, /50/);
  view.state.values.name = input(' ');
  const title = '가'.repeat(100);
  view.state.values.title = input(title);
  const preview = await h.save(view);
  assert.equal(h.store.templates('T', 'U')[0].name, title);
  await h.click(preview, 'template_edit');
  const edit = h.views.at(-1);
  const field = edit.blocks.find(b => b.block_id === 'name').element;
  assert.equal(field.initial_value, title);
  assert.ok(field.max_length >= title.length);
  view.state.values.name = input(title);
  await h.save({ ...edit, state: view.state });
});

test('새 양식 저장 확인 유실 후 고친 이름과 제목을 반영하되 이전 요청이 새 버전을 덮지 못한다', async t => {
  const h = await setup(t);
  const view = builder('ack');
  await assert.rejects(h.submit(view, 'builder_submit', 'U', async () => { throw new Error('접수 실패'); }));
  view.state.values.name = input('개인용');
  view.state.values.title = input('저녁');
  const preview = await h.save(view);
  assert.match(JSON.stringify(preview), /개인용/);
  assert.match(JSON.stringify(preview), /저녁/);
  await h.submit(builder('ack'));
  assert.match(h.acks.at(-1).errors.title, /변경/);
  const [row] = h.store.templates('T', 'U');
  assert.equal(row.revision, 2);
  assert.equal(JSON.parse(row.definition).title, '저녁');
  assert.equal(row.name, '개인용');
});

test('슬래시 명령 안내는 봇의 개인 메시지로 한 번만 보낸다', async t => {
  const h = await setup(t);
  const send = t.mock.method(h.client.chat, 'postEphemeral');
  const respond = t.mock.fn();
  await h.command('잘못된 인자', 'tr', respond);
  assert.equal(send.mock.callCount(), 1);
  assert.deepEqual(send.mock.calls[0].arguments[0], { channel: 'C', user: 'U', text: h.notes[0] });
  assert.equal(respond.mock.callCount(), 0);
});

test('채널 접근이 명확히 거절되면 같은 안내를 respond로 한 번만 보낸다', async t => {
  const h = await setup(t);
  for (const error of ['not_in_channel', 'channel_not_found']) {
    const send = t.mock.fn(async () => { throw { data: { ok: false, error } }; });
    h.client.chat.postEphemeral = send;
    const respond = t.mock.fn();
    await h.command('결과', 'tr', respond);
    assert.equal(send.mock.callCount(), 1);
    assert.equal(respond.mock.callCount(), 1);
    assert.deepEqual(respond.mock.calls[0].arguments[0], {
      response_type: 'ephemeral', replace_original: false, text: send.mock.calls[0].arguments[0].text
    });
  }
});

test('창 열기 실패 안내의 전송 결과가 불명확하면 로그만 남긴다', async t => {
  const h = await setup(t);
  h.client.views.open = async () => { throw { data: { error: 'expired_trigger_id' } }; };
  for (const error of [{ code: 'ETIMEDOUT' }, { data: { ok: false, error: 'internal_error' } }]) {
    const send = t.mock.fn(async () => { throw error; });
    h.client.chat.postEphemeral = send;
    const respond = t.mock.fn();
    await h.command('생성', 'tr', respond);
    assert.equal(send.mock.callCount(), 1);
    assert.equal(respond.mock.callCount(), 0);
    assert.equal(h.logs.at(-1).operation, 'notify');
  }
});
