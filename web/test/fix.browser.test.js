// 「고치기」 화면 — 진짜 브라우저에서 끝까지 저장해 보고 다시 읽는다.
//
// 파일을 열고 누르는 틀은 browser.test.js 와 같다. 그쪽이 이미 천 줄이 넘어
// 이 칸만 따로 떼었다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixture = (name) => join(root, 'test', 'fixtures', name);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

let chromium = null;
try {
  ({ chromium } = createRequire(import.meta.url)('playwright'));
} catch { /* 없으면 건너뛴다 */ }

async function withPage(picker, body) {
  const server = createServer((request, response) => {
    const path = request.url === '/' ? '/index.html' : decodeURIComponent(request.url);
    try {
      const bytes = readFileSync(join(root, path));
      response.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream' });
      response.end(bytes);
    } catch {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript((fake) => {
      window.showSaveFilePicker = fake ? async ({ suggestedName }) => {
        window.savedAs = suggestedName;
        const folder = await navigator.storage.getDirectory();
        return folder.getFileHandle('saved.bin', { create: true });
      } : undefined;
    }, picker);
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await body(page);
    assert.deepEqual(errors, [], '브라우저에서 오류가 났습니다');
  } finally {
    await browser.close();
    server.close();
  }
}

const open = async (page, name) => {
  await page.setInputFiles('#file', fixture(name));
  await page.waitForFunction(() => document.querySelectorAll('#fixTracks .fix-track').length > 0
    && !document.getElementById('file').disabled, { timeout: 30000 });
};

const it = (name, picker, body) => test(name, { timeout: 120000 }, async (t) => (
  chromium ? withPage(picker, body) : t.skip('playwright 가 없습니다')));

it('제목·이름·언어·챕터를 고치고 소리를 빼서 한 번에 저장한다', true, async (page) => {
  await open(page, 'loaded.mkv');
  assert.ok(await page.isDisabled('#fixSave'), '고친 것이 없으면 저장할 것도 없다');

  await page.fill('#fixTitle', '새 제목');
  await page.uncheck('#fixTracks .fix-track:nth-child(2) .fix-head input');
  const subtitle = '#fixTracks .fix-track:nth-child(3)';
  await page.click(`${subtitle} summary`);
  await page.fill(`${subtitle} .fix-more input[type="text"]`, '고친 자막');
  await page.selectOption(`${subtitle} select`, 'ja');
  await page.check(`${subtitle} .fix-flag:nth-child(2) input`);

  await page.click('#fixChapterSummary');
  const chapter = (row, column) => `#fixChapters .fix-chapter:nth-child(${row}) input:nth-child(${column})`;
  await page.fill(chapter(1, 2), '바꾼 이름');
  await page.click('#fixChapters .fix-chapter:nth-child(2) button');
  await page.click('#chapterAdd');
  await page.fill(chapter(3, 1), '0:03');
  await page.fill(chapter(3, 2), '넣은 장');

  assert.equal(await page.textContent('#fixCount'),
    '제목 고치기 · 소리 1개 빼기 · 트랙 1개 정보 고치기 · 챕터 고치기');
  await page.click('#fixSave');
  await page.waitForFunction(() => document.getElementById('status').textContent.includes('저장했습니다'),
    { timeout: 30000 });
  assert.equal(await page.evaluate(() => window.savedAs), 'loaded.edited.mkv');

  const saved = await page.evaluate(async () => {
    const { readStructure } = await import('./src/structure.js');
    const folder = await navigator.storage.getDirectory();
    const file = await (await folder.getFileHandle('saved.bin')).getFile();
    const made = await readStructure(file);
    return {
      title: made.title,
      tracks: made.tracks.map((one) => [one.kind, one.name, one.language, one.forced]),
      chapters: made.chapters.map((one) => [one.startMs, one.title]),
      attachments: made.attachments.length,
    };
  });
  assert.equal(saved.title, '새 제목');
  assert.deepEqual(saved.tracks.map((one) => one[0]), ['video', 'subtitle', 'subtitle']);
  assert.deepEqual(saved.tracks[1], ['subtitle', '고친 자막', 'ja', true]);
  // 이름만 고친 장의 시각은 그대로여야 한다.
  assert.deepEqual(saved.chapters, [[0, '바꾼 이름'], [3000, '넣은 장'], [4500, '끝맺음']]);
  assert.equal(saved.attachments, 2, '손대지 않은 첨부가 사라졌습니다');
});

it('되돌리면 고친 것이 없어지고, 잘못 적은 칸은 막대가 말해 준다', true, async (page) => {
  await open(page, 'loaded.mkv');
  await page.fill('#cutAt', '4');
  await page.fill('#cutEnd', '2');
  assert.match(await page.textContent('#fixCount'), /끝낼 곳보다 뒤/);
  await page.fill('#cutEnd', '5');
  assert.equal(await page.textContent('#cutLeft'), '남는 길이 0:01');
  // 고치는 동안에는 '자막 추출' 막대가 아니라 이 막대가 바닥에 붙는다.
  assert.deepEqual(
    await page.evaluate(() => [...document.querySelectorAll('.actionbar.docked')]
      .map((bar) => bar.closest('section').id)),
    ['fixSection'],
  );

  await page.click('#fixReset');
  assert.equal(await page.inputValue('#cutAt'), '');
  assert.ok(await page.isDisabled('#fixSave'));

  for (const box of await page.$$('#fixTracks .fix-head input')) await box.uncheck();
  assert.match(await page.textContent('#fixCount'), /모두 뺄 수는 없습니다/);
});

it('MP4 는 길이와 트랙만 고치고, 저장 창이 없으면 내려받는다', false, async (page) => {
  await open(page, 'sound.mp4');
  // 안 되는 것은 까닭을 적어 둔다.
  assert.ok(await page.isVisible('#fixMkvOnly'));
  assert.ok(await page.isHidden('#fixTitleField'));
  assert.ok(await page.isHidden('#fixChapterFold'));

  const before = await page.$$eval('#fixTracks .fix-track', (rows) => rows.length);
  await page.uncheck('#fixTracks .fix-track:nth-child(2) .fix-head input');
  await page.fill('#cutEnd', '1.5');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#fixSave')]);
  assert.equal(download.suggestedFilename(), 'sound.edited.mp4');

  const bytes = [...readFileSync(await download.path())];
  const after = await page.evaluate(async (data) => {
    const { readStructure } = await import('./src/structure.js');
    const made = await readStructure(new File([new Uint8Array(data)], 'x.mp4'));
    return { tracks: made.tracks.length, durationMs: made.durationMs };
  }, bytes);
  assert.equal(after.tracks, before - 1);
  assert.ok(Math.abs(after.durationMs - 1500) < 60, `길이: ${after.durationMs}`);
});

// 제목이 없는 배포본은 점으로만 이어진 긴 파일 이름이 제목 자리에 들어간다. 줄 바꿀
// 자리가 없어 화면 밖으로 밀고 나갔고, 아이폰이 페이지를 통째로 줄여 버렸다.
for (const width of [320, 375]) {
  it(`이름이 긴 파일도 폰 화면(${width}) 밖으로 안 넘친다`, false, async (page) => {
    await page.setViewportSize({ width, height: 700 });
    const name = 'Some.Very.Long.Movie.Name.2023.KOREAN.1080p.WEB-DL.x265.10bit.AAC5.1-RELEASEGROUPNAME.mkv';
    await page.setInputFiles('#file', {
      name, mimeType: 'video/x-matroska', buffer: readFileSync(fixture('sound.mkv')),
    });
    await page.waitForFunction(() => document.querySelectorAll('#fixTracks .fix-track').length > 0
      && !document.getElementById('file').disabled, { timeout: 30000 });
    assert.equal(await page.textContent('#fileTitle'), name, '제목 없는 파일이라야 뜻이 있는 시험이다');
    await page.evaluate(() => document.querySelectorAll('details').forEach((one) => { one.open = true; }));
    await page.fill('#cutEnd', '1');

    const seen = await page.evaluate(() => {
      const edge = document.documentElement.clientWidth;
      return {
        page: document.documentElement.scrollWidth,
        // 접는 칸은 넘친 것을 잘라 감추므로 페이지 폭만 보아서는 모른다.
        out: [...document.querySelectorAll('body *')]
          .filter((one) => one.getBoundingClientRect().right > edge + 1)
          .map((one) => one.id || one.className || one.tagName),
      };
    });
    assert.deepEqual(seen, { page: width, out: [] });
  });
}
