import test from 'node:test';
import assert from 'node:assert/strict';

test('홈 화면은 Slack 한도 안에서 읽기 전용 블록만 사용한다', async () => {
  const { homeView } = await import('../src/home.js');
  const { type, blocks } = homeView();
  assert.equal(type, 'home');
  assert.ok(blocks.length > 0 && blocks.length <= 100);
  for (const block of blocks) {
    assert.ok(['header', 'section', 'divider'].includes(block.type));
    if (block.type === 'divider') continue;
    assert.ok(block.text.text.length > 0 && block.text.text.length <= (block.type === 'header' ? 150 : 3000));
    if (block.type === 'header') assert.equal(block.text.type, 'plain_text');
    assert.equal(block.accessory, undefined);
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
