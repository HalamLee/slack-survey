const plain = text => ({ type: 'plain_text', text });
const opt = (text, value) => ({ text: plain(text), value });
const types = [opt('단일 선택', 'single'), opt('복수 선택', 'multiple')];
const visibility = [opt('만든 사람만', 'creator'), opt('모두', 'all')];
const otherOption = opt('기타 선택지 추가', 'yes');
const valueAt = (state, block, action) => state[block]?.[action];

function textBlock(block, label, value, multiline = false, optional = false, max = 200) {
  return {
    type: 'input', block_id: block, label: plain(label), optional,
    element: {
      type: 'plain_text_input', action_id: 'input', multiline, max_length: max,
      ...(value ? { initial_value: value } : {})
    }
  };
}

export function builderView(meta, state = {}) {
  const limits = { ...meta.limits };
  const name = valueAt(state, 'name', 'input')?.value;
  const blocks = [
    { type: 'section', text: plain('양식을 저장하면 미리보기가 열립니다. 바로 게시하거나 닫고 나중에 사용할 수 있습니다.') },
    { ...textBlock('name', '양식 이름', name, false, true, Math.max(50, name?.length ?? 0)),
      hint: plain('나만 볼 수 있고 채널에는 표시되지 않습니다. 비워 두면 설문 제목을 사용합니다.') },
    textBlock('title', '설문 제목', valueAt(state, 'title', 'input')?.value, false, false, 100),
    {
      type: 'input', block_id: 'visibility', label: plain('결과 공개 범위'),
      hint: plain('기타 의견 원문은 만든 사람이 볼 수 있습니다.'),
      element: { type: 'static_select', action_id: 'input', options: visibility,
        initial_option: visibility.find(o => o.value === state.visibility?.input.selected_option?.value) ?? visibility[0] }
    }
  ];
  for (let i = 0; i < meta.count; i++) {
    const type = valueAt(state, 'type' + i, 'input')?.selected_option?.value ?? 'single';
    const other = valueAt(state, 'other' + i, 'input');
    blocks.push({ type: 'divider' });
    blocks.push(textBlock('question' + i, 'Q' + (i + 1) + ' 질문', valueAt(state, 'question' + i, 'input')?.value));
    blocks.push(textBlock('options' + i, '선택지 · 한 줄에 하나씩 2개 이상', valueAt(state, 'options' + i, 'input')?.value, true, false, 760));
    blocks.push({
      type: 'input', block_id: 'type' + i, dispatch_action: true, label: plain('선택 방식'),
      element: { type: 'static_select', action_id: 'input', options: types, initial_option: types.find(o => o.value === type) ?? types[0] }
    });
    const limit = valueAt(state, 'max' + i, 'input');
    if (limit) limits[i] = limit.value;
    if (type === 'multiple') {
      blocks.push(textBlock('max' + i, '복수 선택 최대 개수 · 비워 두면 제한 없음', limits[i], false, true, 2));
    }
    blocks.push({
      type: 'input', block_id: 'other' + i, label: plain('기타 응답'), optional: true,
      element: { type: 'checkboxes', action_id: 'input', options: [otherOption],
        ...(other?.selected_options?.length ? { initial_options: [otherOption] } : {}) }
    });
  }
  delete limits[meta.count];
  const controls = [];
  if (meta.count < 10) controls.push({ type: 'button', text: plain('문항 추가'), action_id: 'builder_add' });
  if (meta.count > 1) controls.push({ type: 'button', text: plain('마지막 문항 제거'), action_id: 'builder_remove' });
  if (controls.length) blocks.push({ type: 'actions', elements: controls });
  return {
    type: 'modal', callback_id: 'builder_submit', private_metadata: JSON.stringify({ ...meta, limits }),
    title: plain(meta.templateId ? '양식 수정' : '새 양식 만들기'), submit: plain('양식 저장'), close: plain('취소'), blocks
  };
}

export function editView(meta, definition, name) {
  const input = value => ({ input: { value } });
  const select = value => ({ input: { selected_option: { value } } });
  const state = { name: input(name), title: input(definition.title), visibility: select(definition.visibility) };
  definition.questions.forEach((q, i) => {
    const prefix = 'Q' + (i + 1) + '. ';
    state['question' + i] = input(definition.questions.length > 1 && q.q.startsWith(prefix) ? q.q.slice(prefix.length) : q.q);
    state['options' + i] = input(q.o.join('\n'));
    state['type' + i] = select(q.multiple ? 'multiple' : 'single');
    if (q.max) state['max' + i] = input(String(q.max));
    if (q.other) state['other' + i] = { input: { selected_options: [otherOption] } };
  });
  return builderView({ ...meta, count: definition.questions.length }, state);
}

export function parseBuilder(state, count, savedName) {
  const read = block => valueAt(state, block, 'input')?.value?.trim() ?? '';
  const title = read('title'), questions = [], errors = {};
  const name = read('name');
  if (name.length > 50 && name !== savedName) errors.name = '양식 이름을 50자 이내로 입력해 주세요.';
  if (!title || title.length > 100) errors.title = '제목을 입력해 주세요.';
  for (let i = 0; i < count; i++) {
    const q = read('question' + i);
    const o = read('options' + i).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const multiple = valueAt(state, 'type' + i, 'input')?.selected_option?.value === 'multiple';
    const other = !!valueAt(state, 'other' + i, 'input')?.selected_options?.length;
    const rawMax = read('max' + i);
    const max = multiple && rawMax ? Number(rawMax) : null;
    if (!q || q.length > 200) errors['question' + i] = '질문을 200자 이내로 입력해 주세요.';
    const duplicate = o.find((v, n) => o.indexOf(v) !== n);
    const total = o.length + Number(other);
    let problem;
    if (o.length < 2) problem = '선택지를 2개 이상 입력해 주세요.';
    else if (total > 10) problem = '기타를 포함해 최대 10개까지 입력할 수 있습니다.';
    else if (o.some(v => v.length > 75)) problem = '선택지 하나당 75자까지 입력할 수 있습니다.';
    else if (duplicate) problem = '중복된 선택지를 지워 주세요. (' + duplicate + ')';
    else if (other && o.includes('기타')) problem = '기타가 자동으로 추가됩니다. 직접 입력한 기타를 지워 주세요.';
    if (problem) errors['options' + i] = problem;
    if (multiple && rawMax) {
      if (!/^\d+$/.test(rawMax) || max < 1) errors['max' + i] = '1 이상의 정수를 입력해 주세요.';
      else if (max > total) errors['max' + i] = '선택지 수(' + total + '개) 이하로 입력해 주세요.';
    }
    questions.push({ q: count === 1 ? q : 'Q' + (i + 1) + '. ' + q, o, multiple, max, other });
  }
  const access = state.visibility?.input.selected_option?.value === 'all' ? 'all' : 'creator';
  return { name: name || title, definition: { title, questions, visibility: access }, errors };
}

export function publishView(text) {
  return {
    type: 'modal', title: plain('설문 게시'), close: plain('닫기'),
    blocks: [{ type: 'section', text: plain(text) }]
  };
}
