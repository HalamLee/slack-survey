import { App, LogLevel, webApi } from '@slack/bolt';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openStore } from './store.js';
import { registerHandlers, registerFatalHandlers, logError } from './handlers.js';

registerFatalHandlers();
const { SLACK_BOT_TOKEN, SLACK_APP_TOKEN, SURVEY_HASH_KEY, SURVEY_DATA_DIR } = process.env;
if (!SLACK_BOT_TOKEN || !SLACK_APP_TOKEN || !SURVEY_HASH_KEY || SURVEY_HASH_KEY.length < 32 || !SURVEY_DATA_DIR) {
  throw new Error('Slack 토큰, SURVEY_HASH_KEY, SURVEY_DATA_DIR 설정을 확인해 주세요.');
}
mkdirSync(SURVEY_DATA_DIR, { recursive: true, mode: 0o700 });
const store = openStore(join(SURVEY_DATA_DIR, 'survey.sqlite'));
const logger = {
  debug() {}, info() {}, warn() {}, setLevel() {}, setName() {},
  getLevel: () => LogLevel.ERROR, error: error => logError('sdk', error)
};
const app = new App({
  token: SLACK_BOT_TOKEN, appToken: SLACK_APP_TOKEN, socketMode: true, logLevel: LogLevel.ERROR, logger
});
// 게시와 메시지 갱신의 요청 한도가 창 열기와 Socket Mode 재연결을 지연시키지 않게 분리한다.
const publisher = new webApi.WebClient(SLACK_BOT_TOKEN, {
  logger, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: 10000
});
registerHandlers(app, store, SURVEY_HASH_KEY, publisher);
try { await app.start(); }
catch (error) { logError('start', error); store.close(); process.exit(1); }
console.log('설문조사 앱이 Slack에 연결됐습니다.');
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => { await app.stop(); store.close(); process.exit(0); });
}
