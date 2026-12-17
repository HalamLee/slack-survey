import { DEFAULT_SURVEY, OTHER, summarize, definitionOf } from './survey.js';
const plain = text => ({ type: 'plain_text', text });
const markdown = text => ({ type: 'mrkdwn', text, verbatim: true });
const boldQuestion = text => ({
  type: 'rich_text',
  elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text, style: { bold: true } }] }]
});
const escapeText = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const button = (action_id, text, value) => ({ type: 'button', text: plain(text), action_id, value });
const status = closed => closed ? '마감' : '진행 중';
const question = (q, definition) => definition.questions.length === 1 ? q.replace(/^Q1\.\s*/, '') : q;

function questionLabel(q, definition) {
  const rule = !q.multiple ? '하나만 선택' : '복수 선택' + (q.max ? ' · 최대 ' + q.max + '개' : '');
  const label = question(q.q, definition).replace(/\s*\((복수 선택(?: · 최대 \d+개)?|최대 \d+개 선택|하나만 선택|단일 선택)\)$/, '');
  return label + ' (' + rule + ')';
}

function inputs(definition, saved) {
  const blocks = [];
  definition.questions.forEach((q, i) => {
    const options = [...q.o.map((text, n) => ({ text: plain(text), value: String(n) })),
      ...(q.other ? [{ text: plain('기타'), value: OTHER }] : [])];
    const element = { type: q.multiple ? 'checkboxes' : 'radio_buttons', action_id: 'select' + i, options };
    if (saved?.[i]?.values?.length) {
      const selected = options.filter(o => saved[i].values.includes(o.value));
      if (q.multiple) element.initial_options = selected;
      else if (selected.length) element.initial_option = selected[0];
    }
    blocks.push({ type: 'input', block_id: 'q' + i, label: plain(questionLabel(q, definition)), element });
    if (q.other) blocks.push({
      type: 'input', block_id: 'other' + i, optional: true,
      label: plain((definition.questions.length > 1 ? 'Q' + (i + 1) + ' ' : '') + '기타 의견'),
      element: { type: 'plain_text_input', action_id: 'text' + i, multiline: !!saved, max_length: 500,
        ...(saved?.[i]?.other ? { initial_value: saved[i].other } : {}) }
    });
  });
  return blocks;
}

export function messageForm(id, { creator, count = 0, closed } = {}, definition = DEFAULT_SURVEY) {
  const access = definition.visibility === 'all' ? '모두' : '만든 사람만';
  const summary = count + '명 참여 · 결과 공개 ' + access + ' · ' + status(closed);
  const blocks = [
    { type: 'header', text: plain('📢 ' + definition.title) },
    { type: 'context', elements: [markdown('만든 사람 <@' + creator + '> · ' + summary)] }
  ];
  const elements = [];
  if (closed) {
    blocks.push({ type: 'section', text: plain('마감된 설문입니다. 더 이상 응답할 수 없습니다.') });
    for (const q of definition.questions) {
      const lines = q.o.map(o => '• ' + o);
      if (q.other) lines.push('• 기타');
      blocks.push(boldQuestion(questionLabel(q, definition)));
      blocks.push({ type: 'section', text: plain(lines.join('\n')) });
    }
  } else {
    let hint = '선택한 뒤 응답 제출을 눌러 주세요.';
    if (definition.questions.some(q => q.other)) hint += ' 기타를 선택하면 의견을 입력해 주세요. 기타 의견 원문은 만든 사람이 볼 수 있습니다.';
    blocks.push({ type: 'section', text: plain(hint) }, ...inputs(definition));
    elements.push({ ...button('form_submit', '응답 제출', id), style: 'primary' });
  }
  elements.push(button('form_mine', closed ? '내 응답 보기' : '내 응답 보기·수정', id), button('survey_results', '결과 보기', id));
  blocks.push({ type: 'actions', elements });
  return { text: escapeText(definition.title) + ' · ' + summary, mrkdwn: false, link_names: false, blocks };
}

export function submitNoticeView(text) {
  return {
    type: 'modal', title: plain('응답 제출 안내'), close: plain('닫기'),
    blocks: [{ type: 'section', text: plain(text.slice(0, 3000)) }]
  };
}

export function responseView(id, answers, definition = DEFAULT_SURVEY, revision = 1, closed = false) {
  const blocks = [{ type: 'section', text: plain(definition.title) }];
  if (closed) {
    blocks.push({ type: 'section', text: plain('마감된 설문입니다. 저장된 응답만 확인할 수 있습니다.') });
    definition.questions.forEach((q, i) => {
      const lines = answers[i].values.map(v => v === OTHER ? '기타 · ' + answers[i].other : q.o[v]);
      blocks.push({ type: 'section', text: plain([question(q.q, definition), ...lines].join('\n')) });
    });
  } else blocks.push(...inputs(definition, answers));
  return {
    type: 'modal', callback_id: 'response_save', private_metadata: JSON.stringify({ id, revision }),
    title: plain(closed ? '내 응답 보기' : '내 응답 보기·수정'), close: plain('닫기'), blocks,
    ...(!closed ? { submit: plain('변경사항 저장') } : {})
  };
}

export function parseState(state = {}, definition = DEFAULT_SURVEY) {
  const answers = [], fields = {};
  definition.questions.forEach((q, i) => {
    const field = state['q' + i]?.['select' + i];
    const values = q.multiple ? (field?.selected_options ?? []).map(o => o.value) :
      (field?.selected_option ? [field.selected_option.value] : []);
    const label = definition.questions.length === 1 ? '질문' : 'Q' + (i + 1);
    const valid = values.every(v => v === OTHER && q.other || q.o.some((_, n) => String(n) === v));
    if (!values.length) fields['q' + i] = label + '에 답해 주세요.';
    else if (!valid || new Set(values).size !== values.length) fields['q' + i] = label + '의 선택지를 다시 확인해 주세요.';
    else if (q.max && values.length > q.max) fields['q' + i] = label + '에서 최대 ' + q.max + '개까지 고를 수 있습니다. 지금 ' + values.length + '개를 골랐습니다.';
    const other = (state['other' + i]?.['text' + i]?.value ?? '').trim();
    if (values.includes(OTHER)) {
      if (!other) fields['other' + i] = label + '의 기타 의견을 입력해 주세요.';
      else if (other.length > 500) fields['other' + i] = label + '의 기타 의견을 500자 이내로 줄여 주세요.';
    }
    answers.push({ values, ...(values.includes(OTHER) ? { other } : {}) });
  });
  return { answers, fields, errors: Object.values(fields) };
}

export function resultsView(rows, definition = DEFAULT_SURVEY, { id, creator, closed, channel } = {}) {
  const blocks = [
    { type: 'header', text: plain(definition.title) },
    { type: 'section', text: plain(status(closed) + ' · 총 응답 ' + rows.length + '건 · 비율은 전체 응답자 기준입니다. 복수 선택의 합계는 100%를 넘을 수 있습니다.') }
  ];
  if (creator) blocks.push({ type: 'actions', elements: [
    closed ? button('survey_reopen', '다시 열기', id) : button('survey_close', '설문 마감', id)
  ] });
  summarize(rows, definition).forEach(s => {
    const lines = s.counts.map(c => {
      const ratio = rows.length ? c.count / rows.length : 0;
      const percent = Math.round(ratio * 100);
      const filled = Math.round(ratio * 8);
      return c.label + '\n' + '🟦'.repeat(filled) + '▫️'.repeat(8 - filled) + '  ' + percent + '% · ' + c.count + '표';
    });
    blocks.push({ type: 'divider' });
    blocks.push(boldQuestion(question(s.question, definition)));
    blocks.push({ type: 'section', text: plain(lines.join('\n\n')) });
    if (creator && s.comments.length) {
      const comments = s.comments.slice(0, 10).map(c => {
        const chars = Array.from(c);
        return '• ' + (chars.length > 140 ? chars.slice(0, 140).join('') + '…' : c);
      });
      if (s.comments.length > 10) comments.push('기타 의견은 최대 10건까지 표시합니다.');
      blocks.push({ type: 'section', text: plain('기타 의견 (' + s.comments.length + '건)\n' + comments.join('\n')) });
    }
  });
  return { type: 'modal', title: plain('설문 응답 통계'), private_metadata: JSON.stringify({ id, channel }), close: plain('닫기'), blocks };
}

export function listView(surveys, channel, offset = 0) {
  const blocks = surveys.slice(offset, offset + 20).map(s => {
    const time = new Date(s.published_at).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });
    return { type: 'section', text: plain(definitionOf(s).title + '\n' + time + ' · ' + status(s.closed)),
      accessory: button('results_select', '결과 보기', s.id) };
  });
  const elements = [];
  if (offset > 0) elements.push(button('results_prev', '이전', String(offset - 20)));
  if (offset + 20 < surveys.length) elements.push(button('results_next', '다음', String(offset + 20)));
  if (elements.length) blocks.push({ type: 'actions', elements });
  return { type: 'modal', title: plain('이 채널에서 만든 설문'), private_metadata: JSON.stringify({ channel }), close: plain('닫기'), blocks };
}

export function templateListView(rows, team, channel, command, offset = 0) {
  const blocks = [];
  if (!rows.length) blocks.push({ type: 'section', text: plain('저장한 양식이 없습니다. ' + command + ' 생성으로 먼저 만들어 주세요.') });
  for (const row of rows.slice(0, 20)) {
    const { title, questions } = definitionOf(row);
    blocks.push({ type: 'section', text: plain(row.name + ' · ' + questions.length + '문항'),
      accessory: button('template_pick', '미리보기', row.id) });
    if (row.name !== title) blocks.push({ type: 'context', elements: [plain('설문 제목 · ' + title)] });
  }
  const elements = [];
  if (offset > 0) elements.push(button('template_prev', '이전', String(offset - 20)));
  if (rows.length > 20) elements.push(button('template_next', '다음', String(offset + 20)));
  if (elements.length) blocks.push({ type: 'actions', elements });
  return { type: 'modal', title: plain('게시할 양식 선택'), close: plain('닫기'),
    private_metadata: JSON.stringify({ team, channel, command, offset }), blocks };
}

export function previewView(meta, definition, name, notice) {
  const blocks = [
    { type: 'context', elements: [plain('양식 이름 (나만 보임) · ' + name)] },
    { type: 'header', text: plain('설문 제목 · ' + definition.title) },
    { type: 'section', text: markdown('게시할 채널 <#' + meta.channel + '> · 결과 공개 ' +
      (definition.visibility === 'all' ? '모두' : '만든 사람만')) }
  ];
  if (notice) blocks.unshift({ type: 'section', text: plain(notice) });
  for (const q of definition.questions) {
    const lines = [questionLabel(q, definition), ...q.o.map(o => '• ' + o), q.other ? '• 기타 (의견 입력)' : '기타 선택지 없음'];
    blocks.push({ type: 'section', text: plain(lines.join('\n')) });
  }
  const elements = [button('template_edit', '수정', meta.templateId), {
    ...button('template_delete', '삭제', meta.templateId), style: 'danger',
    confirm: { title: plain('양식 삭제'), text: plain('이 양식을 삭제할까요? 게시한 설문과 응답은 유지됩니다.'),
      confirm: plain('삭제'), deny: plain('취소'), style: 'danger' }
  }];
  if (meta.offset !== undefined) elements.push(button('template_back', '목록으로', String(meta.offset)));
  blocks.push({ type: 'actions', elements });
  return { type: 'modal', callback_id: 'template_publish', private_metadata: JSON.stringify(meta),
    title: plain('양식 미리보기'), submit: plain('채널에 게시'), close: plain('닫기'), blocks };
}
