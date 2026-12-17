import test from 'node:test';
import assert from 'node:assert/strict';
import { builderView, editView, parseBuilder } from '../src/builder.js';
import { DEFAULT_SURVEY } from '../src/survey.js';

test('builder validates and creates a custom survey', () => {
  const state = {
    title: { input: { value: '팀 설문' } },
    question0: { input: { value: '선호 도구는?' } },
    options0: { input: { value: '문서\n표' } },
    type0: { input: { selected_option: { value: 'multiple' } } },
    max0: { input: { value: '2' } },
    other0: { input: { selected_options: [{ value: 'yes' }] } }
  };
  const { definition, errors } = parseBuilder(state, 1);
  assert.deepEqual(errors, {});
  assert.equal(definition.questions[0].max, 2);
  assert.equal(definition.questions[0].other, true);
  const view = builderView({ team: 't', channel: 'c', count: 2 }, state);
  assert.ok(view.blocks.some(b => b.block_id === 'question1'));
  assert.equal(view.blocks.find(b => b.block_id === 'title').element.initial_value, '팀 설문');
  state.options0.input.value = '문서\n문서';
  assert.ok(parseBuilder(state, 1).errors.options0);
});

test('기본값은 단일 선택, 기타 없음, 만든 사람만 공개다', () => {
  const blocks = builderView({ count: 1 }).blocks;
  const block = id => blocks.find(b => b.block_id === id);
  assert.equal(block('type0').element.initial_option.value, 'single');
  assert.equal(block('type0').dispatch_action, true);
  assert.equal(block('max0'), undefined);
  assert.equal(block('other0').element.initial_options, undefined);
  assert.equal(block('visibility').element.initial_option.value, 'creator');
});

test('선택지와 최대 개수의 문제를 구분한다', () => {
  const state = { type0: { input: { selected_option: { value: 'multiple' } } } };
  for (const [value, error] of [['하나', /2개/], ['표\n표', /중복.*표/], ['a\n' + 'b'.repeat(76), /75자/], [Array.from({length:11}, (_, i) => i).join('\n'), /10개/]]) {
    state.options0 = { input: { value } };
    assert.match(parseBuilder(state, 1).errors.options0, error);
  }
  state.options0.input.value = '가\n나';
  for (const [value, error] of [['두개', /숫자|정수/], ['3', /2개/]]) {
    state.max0 = { input: { value } };
    assert.match(parseBuilder(state, 1).errors.max0, error);
  }
});

test('선택 방식을 바꿨다가 되돌려도 최대 개수와 기타 선택이 유지된다', () => {
  const state = {
    type0: { input: { selected_option: { value: 'single' } } },
    other0: { input: { selected_options: [{ value: 'yes' }] } },
    max0: { input: { value: '2' } }
  };
  const single = builderView({ count: 1 }, state);
  assert.ok(!single.blocks.some(b => b.block_id === 'max0'));
  delete state.max0;
  state.type0.input.selected_option.value = 'multiple';
  const multiple = builderView(JSON.parse(single.private_metadata), state);
  assert.equal(multiple.blocks.find(b => b.block_id === 'max0').element.initial_value, '2');
  assert.equal(multiple.blocks.find(b => b.block_id === 'other0').element.initial_options[0].value, 'yes');
});

test('예시 문항을 수정 화면에서 그대로 저장할 수 있다', () => {
  const name = '점심 모임';
  const edit = editView({ team: 't', templateId: 'a', revision: 1 }, DEFAULT_SURVEY, name);
  const state = {};
  for (const { block_id, element } of edit.blocks.filter(b => b.type === 'input')) {
    state[block_id] = {
      input: {
        value: element.initial_value, selected_option: element.initial_option, selected_options: element.initial_options
      }
    };
  }
  assert.deepEqual(parseBuilder(state, DEFAULT_SURVEY.questions.length, name), {
    name, definition: DEFAULT_SURVEY, errors: {}
  });
});

test('매니페스트는 설문조사 이름과 한글 명령 하나, 기존 권한만 사용한다', async () => {
  const { default: manifest } = await import('../manifest.json', { with: { type: 'json' } });
  assert.equal(manifest.display_information.name, '설문조사');
  assert.equal(manifest.features.bot_user.display_name, '설문조사');
  const commands = manifest.features.slash_commands;
  assert.equal(commands.length, 1);
  assert.equal(commands[0].command, '/설문조사');
  assert.match(commands[0].description, /양식 만들기.*저장한 양식 게시.*결과 확인/);
  assert.equal(commands[0].usage_hint, '생성 | 결과 | 게시');
  assert.deepEqual(manifest.oauth_config.scopes.bot, ['chat:write', 'commands']);
});
