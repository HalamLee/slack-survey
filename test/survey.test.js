import test from 'node:test';
import assert from 'node:assert/strict';
import { respondentKey, OTHER, summarize } from '../src/survey.js';
import { messageForm, parseState, resultsView } from '../src/message-form.js';
import { openStore } from '../src/store.js';

const boldQuestion = text => ({
  type: 'rich_text',
  elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text, style: { bold: true } }] }]
});

function state() {
  const s = {};
  for (let i = 0; i < 3; i++) {
    s['q' + i] = { ['select' + i]: i === 1 ? { selected_option: { value: '0' } } : { selected_options: [{ value: '0' }] } };
  }
  return s;
}
test('메시지에 모든 질문과 한 줄 기타 의견란을 표시한다', () => {
  const blocks = messageForm('id').blocks;
  assert.equal(blocks.filter(b => b.type === 'input').length, 6);
  assert.equal(blocks.filter(b => b.element?.multiline === false).length, 3);
  assert.equal(blocks.find(b => b.block_id === 'q1').element.type, 'radio_buttons');
});

test('마감된 단일 문항은 선택 규칙과 선택지를 읽기 전용으로 표시한다', () => {
  const definition = { title: '마감 설문', questions: [
    { q: 'Q1. <A> & B?', o: ['<A> & B', 'C > D'], other: false }
  ] };
  const { blocks } = messageForm('id', { creator: 'U', closed: true }, definition);
  assert.deepEqual(blocks.map(b => b.type), ['header', 'context', 'section', 'rich_text', 'section', 'actions']);
  assert.deepEqual(blocks[2].text, { type: 'plain_text', text: '마감된 설문입니다. 더 이상 응답할 수 없습니다.' });
  assert.deepEqual(blocks[3], boldQuestion('<A> & B? (하나만 선택)'));
  assert.deepEqual(blocks[4].text, { type: 'plain_text', text: '• <A> & B\n• C > D' });
  assert.deepEqual(blocks.at(-1).elements.map(e => e.action_id), ['form_mine', 'survey_results']);
});

test('마감 메시지와 결과 창의 굵은 질문은 서식 기호와 특수문자를 원문 그대로 담는다', () => {
  const text = 'Q&A <b>굵게</b> *별표* _밑줄_ ~물결~ `코드` 괜찮은가요?';
  const definition = { title: '설문', questions: [{ q: 'Q1. ' + text, o: ['예', '아니요'] }] };
  const closed = messageForm('id', { creator: 'U', closed: true }, definition);
  const results = resultsView([], definition);
  assert.deepEqual([closed.blocks[3], results.blocks[3]], [boldQuestion(text + ' (하나만 선택)'), boldQuestion(text)]);
});

test('마감된 여러 문항은 원래 순서와 문항별 기타 선택을 표시한다', () => {
  const definition = { title: '마감 설문', questions: [
    { q: 'Q1. 시간? (복수 선택)', o: ['오전', '오후'], multiple: true, max: 2, other: true },
    { q: 'Q2. 장소?', o: ['서울', '부산'] },
    { q: 'Q3. 요일?', o: ['월', '화'], multiple: true }
  ] };
  const { blocks } = messageForm('id', { creator: 'U', closed: true }, definition);
  assert.deepEqual(blocks.slice(3, -1).map(b => b.type === 'rich_text' ? b : b.text.text), [
    boldQuestion('Q1. 시간? (복수 선택 · 최대 2개)'), '• 오전\n• 오후\n• 기타',
    boldQuestion('Q2. 장소? (하나만 선택)'), '• 서울\n• 부산',
    boldQuestion('Q3. 요일? (복수 선택)'), '• 월\n• 화'
  ]);
  assert.doesNotMatch(JSON.stringify(blocks), /"type":"(?:input|radio_buttons|checkboxes|plain_text_input)"|form_submit/);
});

test('validates Q3 and requires text for other', () => {
  const s = state();
  s.q2.select2.selected_options = ['0','1','2'].map(value => ({ value }));
  assert.ok(parseState(s).errors.length);
  s.q2.select2.selected_options = [{ value: OTHER }];
  assert.ok(parseState(s).errors.length);
  s.other2 = { text2: { value: '추가 의견' } };
  const { answers, errors } = parseState(s);
  assert.deepEqual(errors, []);
  assert.equal(summarize([answers])[2].comments[0], '추가 의견');
  const view = resultsView([answers]);
  assert.equal(view.type, 'modal');
  assert.ok(view.blocks.some(b => b.text?.text?.includes('100%')));
  assert.ok(view.blocks.some(b => b.text?.text?.includes('🟦')));
});
test('responses are isolated and deduplicated', () => {
  const store = openStore(':memory:');
  store.create({ id: 'a', team: 't', channel: 'c', creator: 'owner' }, 'request');
  store.publish('a', 'c', '1');
  const key = respondentKey('secret', 't', 'a', 'u');
  assert.notEqual(key, respondentKey('secret', 't', 'b', 'u'));
  assert.equal(store.save('a', key, parseState(state()).answers), true);
  assert.equal(store.save('a', key, parseState(state()).answers), false);
  assert.equal(store.responses('a').length, 1);
  assert.deepEqual(store.list('t', 'c', 'other'), []);
  store.close();
});

test('custom surveys use creator-defined questions, limits and choices', () => {
  const definition = { title: '팀 설문', questions: [
    { q: 'Q1. 선호하는 도구는?', o: ['문서', '표'], multiple: true, max: 1, other: false }
  ] };
  const view = messageForm('id', {}, definition);
  assert.ok(view.blocks.some(b => b.label?.text.startsWith('선호하는 도구는?')));
  assert.equal(view.blocks.filter(b => b.type === 'input').length, 1);
  const s = { q0: { select0: { selected_options: [{ value: '0' }, { value: '1' }] } } };
  assert.ok(parseState(s, definition).errors.length);
  s.q0.select0.selected_options.pop();
  assert.deepEqual(parseState(s, definition).errors, []);
  assert.equal(resultsView([parseState(s, definition).answers], definition).type, 'modal');
  const store = openStore(':memory:');
  store.create({ id: 'custom', team: 't', channel: 'c', creator: 'u', definition }, 'request');
  store.publish('custom', 'c', '1');
  assert.deepEqual(JSON.parse(store.survey('custom', 't').definition), definition);
  store.close();
});

test('personal response modal is prefilled and public form has a view button', async () => {
  const { responseView } = await import('../src/message-form.js');
  const answers = Array.from({ length: 3 }, (_, i) => ({ values: [i === 0 ? OTHER : '0'], ...(i === 0 ? { other: '의견' } : {}) }));
  const view = responseView('id', answers);
  assert.equal(view.type, 'modal');
  assert.equal(view.blocks.find(b => b.block_id === 'q0').element.initial_options[0].value, OTHER);
  assert.equal(view.blocks.find(b => b.block_id === 'other0').element.initial_value, '의견');
  assert.ok(messageForm('id').blocks.some(b => b.elements?.some(e => e.action_id === 'form_mine')));
});

test('기본 질문의 규칙을 한 번만 표시하고 상태와 기타 공개 범위를 알린다', () => {
  const { blocks } = messageForm('id', { creator: 'U1', count: 2 });
  const labels = blocks.filter(b => b.block_id?.startsWith('q')).map(b => b.label.text);
  assert.equal(labels[0].match(/복수 선택/g).length, 1);
  assert.match(labels[2], /복수 선택 · 최대 2개/);
  assert.equal(labels[2].match(/최대/g).length, 1);
  assert.match(labels[1], /하나만 선택/);
  assert.match(JSON.stringify(blocks), /U1.*2명.*만든 사람만.*진행 중/);
  assert.match(JSON.stringify(blocks), /기타 의견 원문은 만든 사람이 볼 수 있습니다/);
});

test('미선택, 잘못된 선택, 상한 초과, 기타 누락을 구별한다', () => {
  const s = state();
  for (const [values, message] of [[[], /답해|응답해/], [['00'], /다시/], [['0','1','2'], /최대 2개/], [[OTHER], /기타/]]) {
    s.q2.select2.selected_options = values.map(value => ({ value }));
    assert.match(parseState(s).errors[0], message);
  }
});

test('긴 설문도 블록 제한을 지키고 제목의 멘션은 이스케이프하며 질문은 원문 그대로 담는다', () => {
  const definition = { title: '<!here> & <@U>', questions: Array.from({ length: 10 }, () => ({
    q: '<@U>' + '&'.repeat(196), o: Array.from({ length: 9 }, (_, i) => i + '가'.repeat(74)), multiple: true, other: true
  })) };
  const rows = Array.from({ length: 11 }, () => definition.questions.map(() => ({ values: [OTHER], other: '가'.repeat(149) + '😀'.repeat(170) })));
  const message = messageForm('a', { creator: 'U' }, definition);
  assert.doesNotMatch(message.text, /<!here>|<@U>/);
  assert.equal(message.mrkdwn, false);
  assert.ok(message.blocks.length <= 50);
  const closed = messageForm('a', { creator: 'U', closed: true }, definition);
  const sections = closed.blocks.filter(b => b.type === 'section');
  assert.deepEqual(closed.blocks.filter(b => b.type === 'rich_text'),
    definition.questions.map(q => boldQuestion(q.q + ' (복수 선택)')));
  assert.equal(sections.filter(b => b.text.text.endsWith('\n• 기타')).length, 10);
  assert.ok(closed.blocks.length <= 50);
  assert.ok(sections.every(b => b.text.text.length <= 3000));
  const view = resultsView(rows, definition, { creator: true, id: 'a' });
  assert.ok(view.blocks.length <= 100);
  assert.ok(view.blocks.some(b => b.text?.text === definition.title));
  assert.deepEqual(view.blocks.filter(b => b.type === 'rich_text'), definition.questions.map(q => boldQuestion(q.q)));
  assert.ok(view.blocks.every(b => !b.text || b.text.text.length <= 3000 && b.text.text.isWellFormed()));
  assert.match(JSON.stringify(view), /100% · 11표/);
});

test('질문에 이미 있는 전체 복수 선택 규칙을 중복 표시하지 않는다', () => {
  const definition = { title: '조사', questions: [{ q: '고르세요 (복수 선택 · 최대 2개)', o: ['가', '나'], multiple: true, max: 2 }] };
  const { blocks } = messageForm('a', { creator: 'U' }, definition);
  assert.equal(blocks.find(b => b.block_id === 'q0').label.text, '고르세요 (복수 선택 · 최대 2개)');
});
