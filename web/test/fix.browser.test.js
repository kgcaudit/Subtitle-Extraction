// 「편집」 화면 — 진짜 브라우저에서 끝까지 저장해 보고 다시 읽는다.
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
  await page.click('#modeEdit');
};

const it = (name, picker, body) => test(name, { timeout: 120000 }, async (t) => (
  chromium ? withPage(picker, body) : t.skip('playwright 가 없습니다')));

it('제목·이름·언어·챕터를 고치고 소리를 빼서 한 번에 저장한다', true, async (page) => {
  await open(page, 'loaded.mkv');
  assert.ok(await page.isDisabled('#fixSave'), '고친 것이 없으면 저장할 것도 없다');

  await page.fill('#fixTitle', '새 제목');
  await page.uncheck('#fixTracks [data-track="2"] .fix-head input');
  const subtitle = '#fixTracks [data-track="3"]';
  await page.click(`${subtitle} summary`);
  await page.fill(`${subtitle} .fix-more input[type="text"]`, '고친 자막');
  await page.selectOption(`${subtitle} select`, 'ja');
  await page.check(`${subtitle} .fix-flag:nth-child(2) input`);

  const chapter = (row, column) => `#fixChapters .fix-chapter:nth-child(${row}) input:nth-child(${column + 1})`;
  await page.fill(chapter(1, 2), '바꾼 이름');
  await page.uncheck('#fixChapters .fix-chapter:nth-child(2) input[type="checkbox"]');
  await page.click('#chapterAdd');
  await page.fill(chapter(4, 1), '0:03');
  await page.fill(chapter(4, 2), '넣은 장');

  assert.equal(await page.textContent('#fixCount'),
    '제목 고치기 · 소리 1개 빼기 · 트랙 1개 정보 고치기 · 챕터 1개 빼기 · 챕터 고치기');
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

it('챕터와 트랙을 한꺼번에 고르고 푼다', true, async (page) => {
  await open(page, 'loaded.mkv');
  await page.click('#fixChapterNone');
  assert.equal(await page.textContent('#fixChapterCount'), '3개 중 0개 남김');
  assert.equal(await page.textContent('#fixCount'), '챕터 모두 빼기');
  await page.check('#fixChapters .fix-chapter:nth-child(2) input[type="checkbox"]');
  assert.equal(await page.textContent('#fixCount'), '챕터 2개 빼기');
  await page.click('#fixChapterAll');
  assert.ok(await page.isDisabled('#fixSave'), '다 되돌렸으면 바꾼 것이 없다');

  // 자막 묶음만 한꺼번에. 영상과 소리는 그대로다.
  const subtitles = '#fixTracks .fix-group:has([data-track="3"])';
  await page.click(`${subtitles} button:text("전체 해제")`);
  assert.equal(await page.textContent('#fixCount'), '자막 2개 빼기');
  await page.check('#fixTracks [data-track="3"] .fix-head input');
  assert.equal(await page.textContent(`${subtitles} .count`), '2개 중 1개 남김');

  await page.click('#fixChapterNone');
  await page.click('#fixSave');
  await page.waitForFunction(() => document.getElementById('status').textContent.includes('저장했습니다'),
    { timeout: 30000 });
  const left = await page.evaluate(async () => {
    const { readStructure } = await import('./src/structure.js');
    const folder = await navigator.storage.getDirectory();
    const made = await readStructure(await (await folder.getFileHandle('saved.bin')).getFile());
    return [made.chapters.length, made.tracks.filter((one) => one.kind === 'subtitle').length];
  });
  assert.deepEqual(left, [0, 1]);
  // 저장이 끝난 뒤에도 뺀 챕터의 칸은 꺼져 있어야 한다.
  assert.ok(await page.isDisabled('#fixChapters .fix-chapter:nth-child(1) .time'));
});

it('제목이 파일 이름과 같으면 두 번 적지 않는다', false, async (page) => {
  const load = async (name) => {
    await page.setInputFiles('#file', { name, mimeType: 'video/x-matroska', buffer: readFileSync(fixture('loaded.mkv')) });
    await page.waitForFunction((want) => document.getElementById('openName').textContent === want
      && !document.getElementById('file').disabled, name, { timeout: 30000 });
  };
  await load('속이.꽉.찬.시험본.mkv');
  assert.ok(await page.isHidden('#fileTitle'));
  assert.ok(await page.isVisible('#fileFacts'));
  await load('다른 이름.mkv');
  assert.equal(await page.textContent('#fileTitle'), '속이 꽉 찬 시험본');
  assert.ok(await page.isVisible('#fileTitle'));
});

it('MP4 는 길이와 트랙만 고치고, 저장 창이 없으면 내려받는다', false, async (page) => {
  await open(page, 'sound.mp4');
  // 안 되는 것은 까닭을 적어 둔다.
  assert.ok(await page.isVisible('#fixMkvOnly'));
  assert.ok(await page.isHidden('#fixTitleField'));
  assert.ok(await page.isHidden('#fixChapterPart'));

  const before = await page.$$eval('#fixTracks .fix-track', (rows) => rows.length);
  await page.uncheck('#fixTracks [data-track="2"] .fix-head input');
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
const overflow = (page) => page.evaluate(() => {
  const edge = document.documentElement.clientWidth;
  return {
    page: document.documentElement.scrollWidth,
    // 접는 칸은 넘친 것을 잘라 감추므로 페이지 폭만 보아서는 모른다.
    out: [...document.querySelectorAll('body *')]
      .filter((one) => one.getBoundingClientRect().right > edge + 1)
      .map((one) => one.id || one.className || one.tagName),
  };
});

for (const width of [320, 375]) {
  it(`이름이 긴 파일도 폰 화면(${width}) 밖으로 안 넘친다`, false, async (page) => {
    await page.setViewportSize({ width, height: 700 });
    const name = 'Some.Very.Long.Movie.Name.2023.KOREAN.1080p.WEB-DL.x265.10bit.AAC5.1-RELEASEGROUPNAME.mkv';
    await page.setInputFiles('#file', {
      name, mimeType: 'video/x-matroska', buffer: readFileSync(fixture('sound.mkv')),
    });
    await page.waitForFunction(() => document.querySelectorAll('#fixTracks .fix-track').length > 0
      && !document.getElementById('file').disabled, { timeout: 30000 });
    const tabs = await page.locator('#modes').boundingBox();
    assert.ok(tabs.y + tabs.height < 700, `추출·편집 탭이 첫 화면에 보여야 한다: ${tabs.y}`);
    // 제목·트랙·첨부 이름도 같은 꼴로 길 수 있다.
    await page.evaluate((long) => {
      document.querySelectorAll('.row-title').forEach((one) => { one.hidden = false; });
      document.querySelectorAll('.row-title > span:first-child').forEach((one) => { one.textContent = long; });
    }, name);
    await page.evaluate(() => document.querySelectorAll('details').forEach((one) => { one.open = true; }));
    assert.deepEqual(await overflow(page), { page: width, out: [] }, '추출');
    await page.click('#modeEdit');
    await page.fill('#cutEnd', '1');
    assert.deepEqual(await overflow(page), { page: width, out: [] }, '편집');
  });

  // 추출하고 난 뒤의 화면은 재지 않았더니, 결과 카드가 대사 길이만큼 벌어져 페이지가
  // 화면 밖으로 나간 채로 올라갔다(아이폰에서 드러났다).
  it(`추출한 뒤에도 폰 화면(${width}) 밖으로 안 넘친다`, false, async (page) => {
    await page.setViewportSize({ width, height: 700 });
    await page.setInputFiles('#file', {
      name: 'A.Talent.for.Something.2026.1080p.WEBRip.x265.10bit.AAC5.1.mkv',
      mimeType: 'video/x-matroska', buffer: readFileSync(fixture('many.mkv')),
    });
    await page.waitForFunction(() => document.querySelectorAll('#tracks .track').length === 8
      && !document.getElementById('file').disabled, { timeout: 30000 });
    // 네모가 아니라 줄을 눌러도 골라지고, 다시 누르면 풀린다.
    const picked = () => page.locator('#tracks input:checked').count();
    const before = await picked();
    await page.click('#tracks .track:nth-child(1) .track-title');
    assert.equal(Math.abs(await picked() - before), 1);
    await page.click('#tracks .track:nth-child(1) .track-title');
    assert.equal(await picked(), before);
    await page.click('#selectAll');
    await page.click('#extract');
    await page.waitForFunction(() => document.querySelectorAll('#results .result').length === 8, { timeout: 60000 });
    await page.evaluate(() => {
      document.querySelectorAll('#results .line').forEach((one, index) => {
        one.textContent = index % 2 ? 'Longwordwithoutanyspace'.repeat(6)
          : 'A young man rushes through the crowd, looking back over his shoulder again and again.';
      });
    });
    assert.deepEqual(await overflow(page), { page: width, out: [] });

    // 시각과 대사는 나란한 두 칸이고, 받기는 이름과 같은 줄에 있다.
    const card = await page.evaluate(() => {
      const box = (selector) => document.querySelector(`#results .result:first-child ${selector}`).getBoundingClientRect();
      const [at, line, head, preview] = ['.at', '.line', '.result-head', '.preview'].map(box);
      return { beside: line.left >= at.right && Math.abs(line.top - at.top) < 2, below: preview.top >= head.bottom };
    });
    assert.deepEqual(card, { beside: true, below: true });
  });
}
