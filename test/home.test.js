import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';

test('홈 화면은 Slack 한도 안에서 읽기 전용 블록만 사용한다', async () => {
  const { homeView } = await import('../src/home.js');
  const { type, blocks } = homeView();
  assert.equal(type, 'home');
  assert.ok(blocks.length <= 100);
  const step = ['header', 'section', 'image'];
  assert.deepEqual(blocks.map(block => block.type), [
    'header', 'section', ...step, ...step, ...step, ...step,
    'header', 'section', 'section', 'section', 'section'
  ]);
  for (const block of blocks) {
    assert.equal(block.accessory, undefined);
    if (block.type === 'image') {
      assert.ok(block.alt_text.trim().length > 0 && block.alt_text.length <= 2000);
      assert.ok(block.image_url.length <= 3000);
      continue;
    }
    const limit = block.type === 'header' ? 150 : 3000;
    assert.ok(block.text.text.trim().length > 0 && block.text.text.length <= limit);
    assert.equal(block.text.type, block.type === 'header' ? 'plain_text' : 'mrkdwn');
  }
  assert.match(blocks.at(-1).text.text, /^<https:\/\/github\.com\/HalamLee\/slack-survey#사용법[|][^>]+>$/);
});

test('홈 화면의 그림은 저장소에 있는 PNG를 HTTPS로 가리킨다', async () => {
  const { homeView } = await import('../src/home.js');
  const images = homeView().blocks.filter(block => block.type === 'image');
  const files = ['1-answer.png', '2-create.png', '3-publish.png', '4-result.png'];
  assert.deepEqual(images.map(block => block.image_url), files.map(file =>
    'https://raw.githubusercontent.com/HalamLee/slack-survey/main/docs/images/' + file));
  for (const { image_url } of images) {
    const url = new URL(image_url);
    assert.equal(url.protocol, 'https:');
    const repoPath = url.pathname.replace('/HalamLee/slack-survey/main/', '../');
    const file = statSync(new URL(repoPath, import.meta.url));
    assert.ok(file.isFile() && file.size > 0, repoPath);
  }
});

test('홈 화면의 굵은 글씨 바로 뒤에 글자가 붙지 않는다', async () => {
  // Slack은 닫는 별표 뒤에 조사가 바로 붙으면 굵게 바꾸지 않고 별표를 그대로 보여 준다.
  const { homeView } = await import('../src/home.js');
  const broken = homeView().blocks.filter(block => block.text?.type === 'mrkdwn').flatMap(({ text: { text } }) =>
    [...text.matchAll(/\*[^*\n]+\*/g)].filter(match => /[\p{L}\p{N}]/u.test(text[match.index + match[0].length] ?? ''))
      .map(match => match[0]));
  assert.deepEqual(broken, []);
});
