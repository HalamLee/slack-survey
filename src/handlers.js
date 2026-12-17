import { createHash } from 'node:crypto';
import { respondentKey, newSurveyId, definitionOf } from './survey.js';
import { messageForm, parseState, submitNoticeView, resultsView, responseView, listView, templateListView, previewView } from './message-form.js';
import { builderView, parseBuilder, publishView, editView } from './builder.js';
import { homeView } from './home.js';

const UPDATE_ON_SUBMIT = true;
const retry = '저장하지 못했습니다. 잠시 후 다시 시도해 주세요.';
const closedMessage = '마감된 설문입니다. 응답을 제출하거나 수정할 수 없습니다.';
const duplicate = '이미 제출했습니다. 내 응답 보기·수정에서 확인하거나 수정하세요.';
const publishRejected = new Set([
  'not_in_channel', 'channel_not_found', 'is_archived', 'missing_scope', 'invalid_blocks', 'invalid_auth',
  'invalid_arguments'
]);

export function logError(operation, error, surveyId) {
  const errcode = Number.isInteger(error?.errcode) ? error.errcode : undefined;
  const code = [error?.data?.error, error?.code].find(c =>
    typeof c === 'string' && (/^[a-z_]+$/.test(c) || ['ETIMEDOUT', 'ECONNRESET', 'ERR_SQLITE_ERROR'].includes(c))
  ) ?? 'unknown';
  console.error(JSON.stringify({ timestamp: new Date().toISOString(), operation, surveyId, code, errcode }));
}

export function registerFatalHandlers() {
  for (const event of ['uncaughtException', 'unhandledRejection']) {
    process.on(event, error => {
      logError(event, error);
      process.exit(1);
    });
  }
}

async function notify(send, surveyId) {
  try { await send(); }
  catch (error) { logError('notify', error, surveyId); }
}

const tell = (client, channel, user, text, surveyId) =>
  notify(() => client.chat.postEphemeral({ channel, user, text }), surveyId);
const invalid = errors => ({ response_action: 'errors', errors });
const requestId = (team, kind, id) => createHash('sha256').update(JSON.stringify([team, kind, id])).digest('hex');
const updateView = (client, view, next) => client.views.update({ view_id: view.id, hash: view.hash, view: next });

async function showView(operation, send, reply, surveyId) {
  const start = performance.now();
  try { await send(); }
  catch (error) {
    logError(operation, error, surveyId);
    return reply('화면을 표시하지 못했습니다. 잠시 후 다시 눌러 주세요.');
  }
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), operation, durationMs: Math.round(performance.now() - start) }));
}

export function registerHandlers(app, store, secret, publisher) {
  const keyFor = (survey, user) => respondentKey(secret, survey.team, survey.id, user);
  const result = (survey, user) => resultsView(store.responses(survey.id), definitionOf(survey), {
    id: survey.id, creator: survey.creator === user, closed: survey.closed, channel: survey.channel
  });

  app.event('app_home_opened', async ({ event, client }) => {
    if (event.tab !== 'home') return;
    try { await client.views.publish({ user_id: event.user, view: homeView() }); }
    catch (error) { logError('home_publish', error); }
  });

  function markFailed(id) {
    try { store.fail(id); }
    catch (error) { logError('publish_failed', error, id); }
  }

  async function publish(client, survey) {
    let posted;
    try {
      posted = await (publisher ?? client).chat.postMessage({ channel: survey.channel, ...messageForm(survey.id, survey, survey.definition) });
      if (posted.ok === false) throw { data: posted };
    } catch (error) {
      logError('publish', error, survey.id);
      const code = error.data?.error;
      if (error.code === 'slack_webapi_rate_limited_error' || error.statusCode === 429 || code === 'ratelimited') {
        markFailed(survey.id);
        return '요청 한도를 초과했습니다. 잠시 후 다시 시도해 주세요.';
      }
      if (publishRejected.has(code) || (error.data?.ok === false && !['fatal_error', 'internal_error'].includes(code))) {
        markFailed(survey.id);
        return ['not_in_channel', 'channel_not_found'].includes(code)
          ? '게시하지 못했습니다. 이 채널에 앱을 초대한 뒤 다시 시도해 주세요.'
          : '게시하지 못했습니다. 채널과 앱 권한을 확인해 주세요.';
      }
      return '게시 여부를 확인하지 못했습니다. 다시 게시하기 전에 채널을 확인해 주세요.';
    }
    try {
      if (!posted.channel || !posted.ts) throw new Error();
      store.publish(survey.id, posted.channel, posted.ts);
      return '설문을 게시했습니다. 결과 보기에서 통계를 확인하세요.';
    } catch (error) {
      logError('publish_record', error, survey.id);
      return '메시지를 보냈지만 게시 정보를 저장하지 못했습니다. 다시 게시하지 말고 운영자에게 알려 주세요.';
    }
  }

  // 같은 설문의 이전 갱신이 뒤늦게 마감 상태나 참여 인원을 덮지 않도록 순서대로 보낸다.
  const updating = new Map();
  async function refresh(client, survey) {
    const job = (updating.get(survey.id) ?? Promise.resolve()).then(async () => {
      const current = store.survey(survey.id, survey.team);
      if (!current.message_ts) return false;
      const { text, blocks } = messageForm(current.id, { ...current, count: store.count(current.id) }, definitionOf(current));
      await (publisher ?? client).chat.update({ channel: current.channel, ts: current.message_ts, text, blocks, link_names: false, parse: 'none' });
      return true;
    }).catch(error => { logError('refresh', error, survey.id); return false; });
    updating.set(survey.id, job);
    const ok = await job;
    if (updating.get(survey.id) === job) updating.delete(survey.id);
    return ok;
  }

  async function handleCommand({ command, ack, respond, client }) {
    await ack();
    const { team_id: team, channel_id: channel, user_id: creator, trigger_id } = command;
    const reply = text => notify(async () => {
      try {
        const result = await client.chat.postEphemeral({ channel, user: creator, text });
        if (result?.ok === false) throw { data: result };
      } catch (error) {
        const code = error?.data?.error;
        if (!['not_in_channel', 'channel_not_found', 'user_not_in_channel', 'no_permission', 'missing_scope'].includes(code)) throw error;
        await respond({ response_type: 'ephemeral', replace_original: false, text });
      }
    });
    const sub = command.text.normalize('NFC').trim().toLowerCase();
    if (!sub || sub === '생성' || sub === 'create') {
      return showView('builder_open', () => client.views.open({ trigger_id, view: builderView({ team, channel, command: command.command, count: 1 }) }), reply);
    }
    if (sub === '게시' || sub === 'publish') {
      return showView('templates_open', () => client.views.open({ trigger_id,
        view: templateListView(store.templates(team, creator), team, channel, command.command) }), reply);
    }
    if (sub === '결과' || sub === 'results') {
      const surveys = store.list(team, channel, creator);
      if (!surveys.length) return reply('이 채널에서 내가 만든 설문이 없습니다.');
      const view = surveys.length === 1 ? result(surveys[0], creator) : listView(surveys, channel);
      return showView('results_open', () => client.views.open({ trigger_id, view }), reply,
        surveys.length === 1 ? surveys[0].id : undefined);
    }
    const name = command.command;
    return reply(`양식 만들기는 ${name} 생성, 내 설문 결과는 ${name} 결과, 저장한 양식 게시는 ${name} 게시를 사용하세요.`);
  }
  app.command('/설문조사', handleCommand);
  app.command('/fintech-survey', handleCommand);

  for (const [action, delta] of [['builder_add', 1], ['builder_remove', -1], [{ block_id: /^type\d$/, action_id: 'input' }, 0]]) {
    app.action(action, async ({ ack, body, client }) => {
      await ack();
      const meta = JSON.parse(body.view.private_metadata);
      if (meta.team !== body.team.id) return;
      meta.count = Math.max(1, Math.min(10, meta.count + delta));
      const state = { ...body.view.state?.values, ...body.state?.values };
      const changed = body.actions[0];
      if (!delta && changed.selected_option) state[changed.block_id] = { input: changed };
      return showView('builder_update', () => updateView(client, body.view, builderView(meta, state)),
        text => tell(client, meta.channel, body.user.id, text));
    });
  }

  const missing = '삭제되었거나 사용할 수 없는 양식입니다.';
  const changed = '양식이 변경되었습니다. 최신 내용을 확인한 뒤 다시 시도해 주세요.';
  const replace = view => ({ response_action: 'update', view });
  const preview = ({ team, channel, command, offset }, row, notice) => row
    ? previewView({ team, channel, command, offset, templateId: row.id, revision: row.revision }, definitionOf(row), row.name, notice)
    : publishView(missing);

  app.view('builder_submit', async ({ ack, body, view }) => {
    const meta = JSON.parse(view.private_metadata);
    const team = body.team.id, user = body.user.id;
    if (meta.team !== team) return ack();
    const id = meta.templateId ?? requestId(team, user, view.id);
    let row;
    try {
      const saved = store.template(id, team, user);
      const { name, definition, errors } = parseBuilder(view.state.values, meta.count, saved?.name);
      if (Object.keys(errors).length) return ack(invalid(errors));
      if (meta.templateId) store.editTemplate(id, team, user, meta.revision, definition, name);
      else if (!store.addTemplate(id, team, user, definition, name)) {
        // 첫 저장의 접수 확인이 유실된 경우에만 같은 창에서 고친 내용을 반영한다.
        if (saved && (saved.name !== name || saved.definition !== JSON.stringify(definition))) {
          store.editTemplate(id, team, user, 1, definition, name);
        }
      }
      row = store.template(id, team, user);
      if (!row || row.name !== name || row.definition !== JSON.stringify(definition)) {
        return ack(invalid({ title: row ? changed : missing }));
      }
    } catch (error) {
      logError('template_save', error);
      return ack(invalid({ title: retry }));
    }
    return ack(replace(preview(meta, row, '양식을 저장했습니다. 지금 게시하거나 닫고 나중에 사용할 수 있습니다.')));
  });

  app.action(/^template_(pick|prev|next|back|edit|delete)$/, async ({ ack, body, client }) => {
    await ack();
    const { action_id, value } = body.actions[0];
    const meta = JSON.parse(body.view.private_metadata);
    const team = body.team.id, user = body.user.id;
    if (meta.team !== team) return;
    const list = offset => templateListView(store.templates(team, user, offset), team, meta.channel, meta.command, offset);
    let next;
    try {
      if (action_id === 'template_pick') next = preview(meta, store.template(value, team, user));
      else if (action_id === 'template_edit' || action_id === 'template_delete') {
        if (value !== meta.templateId) return;
        const row = store.template(value, team, user);
        if (!row || row.revision !== meta.revision) next = preview(meta, row, changed);
        else if (action_id === 'template_edit') next = editView(meta, definitionOf(row), row.name);
        else if (store.deleteTemplate(value, team, user, meta.revision)) next = list(0);
        else next = preview(meta, store.template(value, team, user), changed);
      } else next = list(Number(value));
    } catch (error) {
      logError(action_id, error);
      return tell(client, meta.channel, user, retry);
    }
    return showView(action_id, () => updateView(client, body.view, next), text => tell(client, meta.channel, user, text));
  });

  app.view('template_publish', async ({ ack, body, view, client }) => {
    const meta = JSON.parse(view.private_metadata);
    const team = body.team.id, creator = body.user.id;
    if (meta.team !== team) return ack();
    const { templateId, revision, channel } = meta;
    const survey = { id: newSurveyId(), team, channel, creator, templateId, revision };
    let row;
    try {
      row = store.template(templateId, team, creator);
      if (!row || row.revision !== revision) return ack(replace(preview(meta, row, changed)));
      survey.definition = definitionOf(row);
      // 게시권을 얻기 직전 다른 창에서 양식이 바뀌는 경우도 SQL에서 검사한다.
      if (!store.create(survey, requestId(team, 'builder', view.id), true)) {
        row = store.template(templateId, team, creator);
        if (!row || row.revision !== revision) return ack(replace(preview(meta, row, changed)));
        return ack();
      }
    } catch (error) {
      logError('create', error, survey.id);
      return ack(replace(row ? preview(meta, row, retry) : publishView(retry)));
    }
    try { await ack({ response_action: 'update', view: publishView('설문을 게시 중입니다.') }); }
    catch (error) { markFailed(survey.id); throw error; }
    const message = await publish(client, survey);
    // 접수 응답으로 창이 교체되어 이전 창의 해시는 사용할 수 없다.
    return showView('publish_result', () => client.views.update({ view_id: view.id, view: publishView(message) }),
      () => tell(client, survey.channel, survey.creator, message + ' 확인하려면 결과 보기 버튼을 다시 눌러 주세요.', survey.id), survey.id);
  });

  app.action(/^(select|text)\d$/, ({ ack }) => ack());

  app.action(/^(form_submit|form_mine|survey_results)$/, async ({ ack, body, client }) => {
    await ack();
    const channel = body.channel?.id ?? body.container?.channel_id;
    const user = body.user.id;
    const action = body.actions[0];
    let survey, view;
    const reply = text => tell(client, channel, user, text, survey?.id);
    try {
      const ts = body.message?.ts ?? body.container?.message_ts;
      survey = store.survey(action.value, body.team.id);
      if (!survey && ts) {
        store.recover(action.value, body.team.id, channel, ts);
        survey = store.survey(action.value, body.team.id);
      }
      if (!survey || survey.channel !== channel) return reply('설문을 찾을 수 없습니다.');
      if (!survey.message_ts && ts) {
        store.remember(survey.id, ts);
        if (survey.closed && action.action_id !== 'form_submit') void refresh(client, survey);
      }
      const definition = definitionOf(survey);
      if (action.action_id === 'survey_results') {
        if (survey.creator !== user && definition.visibility !== 'all') return reply('결과는 설문을 만든 사람만 볼 수 있습니다.');
        view = result(survey, user);
      } else {
        const key = keyFor(survey, user);
        const saved = store.response(survey.id, key);
        if (action.action_id === 'form_mine') {
          if (!saved) return reply('아직 제출한 응답이 없습니다.');
          view = responseView(survey.id, saved.answers, definition, saved.revision, survey.closed);
        } else {
          const notice = text => showView('submit_notice', async () => {
            const result = await client.views.open({ trigger_id: body.trigger_id, view: submitNoticeView(text) });
            if (result?.ok === false) throw { data: result };
          }, () => reply(text), survey.id);
          const closed = () => Promise.all([notice(closedMessage), refresh(client, survey)]);
          if (survey.closed) return closed();
          if (saved) return notice(duplicate);
          const { answers, errors } = parseState(body.state?.values, definition);
          if (errors.length) return notice(errors.join('\n'));
          if (!store.save(survey.id, key, answers)) {
            return store.survey(survey.id, survey.team).closed ? closed() : notice(duplicate);
          }
        }
      }
    } catch (error) {
      logError(action.action_id, error, survey?.id);
      return reply(action.action_id === 'form_submit' ? retry : '설문을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.');
    }
    if (view) return showView(action.action_id, () => client.views.open({ trigger_id: body.trigger_id, view }), reply, survey.id);
    await Promise.all([
      reply('응답을 제출했습니다. 메시지에서 답을 바꿔도 저장되지 않습니다. ‘내 응답 보기·수정’에서 고쳐 주세요.'),
      UPDATE_ON_SUBMIT && refresh(client, survey)
    ]);
  });

  app.view('response_save', async ({ ack, body, view, client }) => {
    let survey;
    try {
      // 이전 모달은 설문 ID만 전달한다. 이전 후 첫 버전에서만 저장을 허용한다.
      const { id, revision = 1 } = view.private_metadata.startsWith('{')
        ? JSON.parse(view.private_metadata) : { id: view.private_metadata };
      survey = store.survey(id, body.team.id);
      if (!survey || survey.closed) return ack(invalid({ q0: survey ? closedMessage : '설문을 찾을 수 없습니다.' }));
      const { answers, fields, errors } = parseState(view.state.values, definitionOf(survey));
      if (errors.length) return ack(invalid(fields));
      if (!store.update(id, keyFor(survey, body.user.id), answers, revision)) {
        return ack(invalid({ q0: store.survey(id, body.team.id)?.closed ? closedMessage :
          '응답이 변경되었습니다. 내 응답 보기·수정을 다시 열어 주세요.' }));
      }
    } catch (error) {
      logError('response_save', error, survey?.id);
      return ack(invalid({ q0: retry }));
    }
    await ack();
    return tell(client, survey.channel, body.user.id, '응답을 수정했습니다.', survey.id);
  });

  app.action(/^results_(prev|next|select)$/, async ({ ack, body, client }) => {
    await ack();
    const { channel } = JSON.parse(body.view.private_metadata);
    const { action_id, value } = body.actions[0];
    const user = body.user.id;
    if (action_id !== 'results_select') {
      const next = listView(store.list(body.team.id, channel, user), channel, Number(value));
      return showView(action_id, () => updateView(client, body.view, next), text => tell(client, channel, user, text));
    }
    const survey = store.survey(value, body.team.id);
    if (!survey || survey.channel !== channel || survey.creator !== user) return;
    return showView(action_id, () => updateView(client, body.view, result(survey, user)),
      text => tell(client, channel, user, text, survey.id), survey.id);
  });

  app.action(/^survey_(close|reopen)$/, async ({ ack, body, client }) => {
    await ack();
    const { id, channel } = JSON.parse(body.view.private_metadata);
    const { action_id, value } = body.actions[0];
    const user = body.user.id;
    const survey = store.survey(id, body.team.id);
    if (!survey || value !== id || survey.channel !== channel || survey.creator !== user) return;
    try {
      store.setClosed(id, survey.team, user, action_id === 'survey_close');
    } catch (error) {
      logError('set_closed', error, id);
      return tell(client, channel, user, retry, id);
    }
    await Promise.all([
      showView(action_id, () => updateView(client, body.view, result(store.survey(id, survey.team), user)),
        text => tell(client, channel, user, text, id), id),
      refresh(client, survey).then(ok => ok || tell(client, channel, user, survey.message_ts
        ? '설문 상태를 저장했지만 메시지를 갱신하지 못했습니다.'
        : '설문 상태를 저장했습니다. 원래 메시지에서 결과 보기 버튼을 누르면 표시가 갱신됩니다.', id))
    ]);
  });

  app.error(async error => logError('slack', error));
}
