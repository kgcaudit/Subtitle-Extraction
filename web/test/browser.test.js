// 진짜 브라우저에서 처음부터 끝까지 돌려 보고, 결과 SRT 가 파이썬판과 같은지 본다.
//
// 이게 이 프로젝트에서 가장 중요한 시험이다. 자막을 꺼내고, 그림을 해독하고,
// 글자를 읽고, 다듬어 SRT 로 만드는 전 과정을 한 번에 확인하기 때문이다.
//
// 준비물: `npm install && npm run vendor` (문자 인식 엔진을 vendor/ 로 복사)
// Playwright 나 vendor/ 가 없으면 이 시험은 건너뛴다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const vendorReady = existsSync(fileURLToPath(new URL('../vendor/tesseract.min.js', import.meta.url)));

/** 환경에 설치된 크로미움을 찾는다. */
const CHROMIUM_CANDIDATES = [
  '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
];

async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch {
    return null;
  }
}

/**
 * 브라우저와 개발 서버를 띄우고 page 를 넘겨준다.
 *
 * `prepare` 는 페이지를 열기 전에 불린다 — 스크립트가 돌기 전에 손봐야 하는
 * 것(브라우저 기능을 흉내 내거나 없애는 일)에 쓴다.
 */
async function withPage(run, { prepare } = {}) {
  const playwright = await loadPlaywright();
  const { createStaticServer } = await import('../tools/serve.js');
  const server = createStaticServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const executablePath = CHROMIUM_CANDIDATES.find(existsSync);
  const browser = await playwright.chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox'],
  });

  try {
    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    if (prepare) await prepare(page);
    await page.goto(`http://127.0.0.1:${port}/index.html`);
    await run(page, pageErrors);
  } finally {
    await browser.close();
    server.close();
  }
}

/**
 * 파일을 넣고 추출을 끝까지 돌린 뒤, 만들어진 SRT 를 이름과 함께 돌려준다.
 * DVD 자막(.idx/.sub)처럼 두 파일이 짝인 경우를 위해 이름 여럿도 받는다.
 */
async function extractInBrowser(page, videoName, trackCount, prepare = async () => {}) {
  const names = Array.isArray(videoName) ? videoName : [videoName];
  await page.setInputFiles('#file', names.map(fixture));
  await page.waitForFunction(
    (count) => document.querySelectorAll('#tracks .track').length === count,
    trackCount,
    { timeout: 30000 },
  );
  await prepare();
  await page.click('#extract');
  await page.waitForFunction(
    (count) => document.querySelectorAll('#results .result').length === count,
    trackCount,
    { timeout: 540000 },
  );

  return page.evaluate(async () => {
    const items = [...document.querySelectorAll('#results .result')];
    return Promise.all(
      items.map(async (item) => {
        const link = item.querySelector('a');
        return { name: link.download, text: await (await fetch(link.href)).text() };
      }),
    );
  });
}

function assertMatchesPython(produced, expectedPrefix, expectedNames) {
  const byName = Object.fromEntries(produced.map((item) => [item.name, item.text]));
  assert.deepEqual(Object.keys(byName).sort(), expectedNames, '만들어진 파일 이름');

  for (const [name, actual] of Object.entries(byName)) {
    const suffix = name.slice(name.indexOf('.') + 1);
    const expected = readFileSync(fixture(`${expectedPrefix}.${suffix}`), 'utf8');
    assert.equal(actual, expected, `${name} 의 내용이 파이썬판과 다릅니다`);
  }
}

const skipReason = 'playwright 또는 vendor/ 가 없습니다 (npm install && npm run vendor)';

test('MKV: 글자·PGS·VobSub 세 트랙이 파이썬판과 같은 SRT 가 된다', { timeout: 600000 }, async (t) => {
  if (!(await loadPlaywright()) || !vendorReady) return t.skip(skipReason);

  await withPage(async (page, pageErrors) => {
    const produced = await extractInBrowser(page, 'sample.mkv', 3);
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');
    assertMatchesPython(produced, 'expected', [
      'sample.eng.srt',
      'sample.kor.forced.srt',
      'sample.kor.srt',
    ]);
  });
});

test('MP4: 글자 자막 두 트랙이 파이썬판과 같은 SRT 가 된다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright()) || !vendorReady) return t.skip(skipReason);

  await withPage(async (page, pageErrors) => {
    const produced = await extractInBrowser(page, 'sample.mp4', 2);
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');
    assertMatchesPython(produced, 'expected.mp4', ['sample.eng.srt', 'sample.kor.srt']);
  });
});

/** 글자 하나 단위로 얼마나 맞는지. */
function characterAccuracy(expected, actual) {
  const distance = levenshtein(expected, actual);
  return expected.length ? (1 - distance / expected.length) * 100 : 100;
}

function levenshtein(a, b) {
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = previous[0];
    previous[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const temp = previous[j];
      previous[j] = Math.min(previous[j] + 1, previous[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = temp;
    }
  }
  return previous[b.length];
}

test('실제 자막에 가까운 .sup 도 끝까지 처리된다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright()) || !vendorReady) return t.skip(skipReason);
  if (!existsSync(fixture('rich.sup'))) return t.skip('한글 글꼴이 없어 만들지 못한 자료입니다');

  await withPage(async (page, pageErrors) => {
    // 파이썬 정답지가 '한국어+영어' 로 만들어졌으므로 같은 설정으로 맞춘다.
    const produced = await extractInBrowser(page, 'rich.sup', 1, async () => {
      await page.click('.settings > summary');
      await page.selectOption('#ocrLang', 'kor+eng');
    });
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');
    assert.equal(produced.length, 1);

    const expected = readFileSync(fixture('expected.rich.srt'), 'utf8');
    const actual = produced[0].text;

    // 시각은 정확히 같아야 한다 — 여기가 틀리면 자막을 꺼내는 쪽 문제다.
    const times = (text) => [...text.matchAll(/(\d\d:\d\d:\d\d,\d\d\d) --> (\d\d:\d\d:\d\d,\d\d\d)/g)].map((m) => m[0]);
    assert.deepEqual(times(actual), times(expected), '시각이 파이썬판과 다릅니다');

    // 글자는 인식 엔진이 달라(WebAssembly 대 네이티브) 아주 조금 갈릴 수 있다.
    const accuracy = characterAccuracy(expected, actual);
    assert.ok(accuracy >= 95, `글자 일치율이 ${accuracy.toFixed(1)}% 입니다 (95% 이상이어야 함)`);
  });
});

test('인식 언어를 바꿔도 끝까지 처리된다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright()) || !vendorReady) return t.skip(skipReason);
  if (!existsSync(fixture('rich.sup'))) return t.skip('한글 글꼴이 없어 만들지 못한 자료입니다');

  await withPage(async (page, pageErrors) => {
    const produced = await extractInBrowser(page, 'rich.sup', 1, async () => {
      await page.click('.settings > summary'); // 설정은 접혀 있다. 사용자처럼 펼친다.
      await page.selectOption('#ocrLang', 'kor');
      await page.selectOption('#ocrFit', 'off');
    });
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');
    assert.ok(produced[0].text.includes('-->'), 'SRT 가 만들어지지 않았습니다');
  });
});

test('자동 선택이 한글 전용 자막에서는 한국어만 고른다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright()) || !vendorReady) return t.skip(skipReason);
  if (!existsSync(fixture('rich.sup'))) return t.skip('한글 글꼴이 없어 만들지 못한 자료입니다');

  await withPage(async (page) => {
    // 기본값이 '자동' 이므로 아무것도 건드리지 않는다.
    await extractInBrowser(page, 'rich.sup', 1);
    const status = await page.textContent('#status');
    assert.match(status, /한국어만/, `고른 언어가 예상과 다릅니다: ${status}`);
  });
});

test('자동 선택이 한·영 혼합 자막에서는 한국어+영어를 고른다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright()) || !vendorReady) return t.skip(skipReason);

  await withPage(async (page) => {
    await extractInBrowser(page, 'sample.sup', 1);
    const status = await page.textContent('#status');
    assert.match(status, /한국어\+영어/, `고른 언어가 예상과 다릅니다: ${status}`);
  });
});

test('자막이 없는 영상은 그렇다고 알려 준다', { timeout: 120000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page) => {
    await page.setInputFiles('#file', fixture('nosubs.mp4'));
    await page.waitForFunction(() => document.getElementById('status').textContent.includes('자막 트랙이 없습니다'), {
      timeout: 30000,
    });
    assert.equal(await page.isVisible('#trackSection'), false, '트랙 목록이 보이면 안 됩니다');
  });
});

test('VobSub: .idx/.sub 짝을 화면에 넣어도 끝까지 처리된다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright()) || !vendorReady) return t.skip(skipReason);

  // 영상 없이 자막 파일 두 개만 있는 경우다. 파일 고르기에서 둘을 함께 넣는다.
  await withPage(async (page, pageErrors) => {
    const produced = await extractInBrowser(page, ['sample.idx', 'sample.sub'], 1);
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');
    assert.equal(produced.length, 1);

    // 이름은 .idx 가 아니라 알맹이가 든 .sub 과 그 안의 언어(ko)에서 온다.
    assert.equal(produced[0].name, 'sample.ko.srt', '만들어진 파일 이름');

    // 시각은 파이썬판이 같은 .idx 를 읽어 낸 값과 정확히 같아야 한다.
    const golden = JSON.parse(readFileSync(fixture('bitmaps.json'), 'utf8'));
    const stamp = (ms) => {
      const pad = (value, width = 2) => String(value).padStart(width, '0');
      return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:` +
        `${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
    };
    const expectedTimes = golden.vobsubFromIdx.map((cue) => `${stamp(cue.startMs)} --> ${stamp(cue.endMs)}`);
    const actualTimes = [...produced[0].text.matchAll(/\d\d:\d\d:\d\d,\d\d\d --> \d\d:\d\d:\d\d,\d\d\d/g)]
      .map((match) => match[0]);
    assert.deepEqual(actualTimes, expectedTimes, '시각이 파이썬판과 다릅니다');
  });
});

test('VobSub: .idx 와 .sub 을 하나씩 차례로 골라도 이어진다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright()) || !vendorReady) return t.skip(skipReason);

  // 휴대폰 파일 고르기는 대개 한 번에 하나만 고르게 한다. 그래서 한 번에 둘을
  // 못 고르는 상황이 실제 사용 환경이다. 여기서는 그 경우를 그대로 재현한다.
  await withPage(async (page, pageErrors) => {
    // 1) 먼저 .sub 만 고른다 → 오류가 아니라 '이제 .idx 를 고르라' 는 안내여야 한다.
    await page.setInputFiles('#file', fixture('sample.sub'));
    await page.waitForFunction(
      () => document.getElementById('status').classList.contains('waiting'),
      { timeout: 30000 },
    );
    const waiting = await page.textContent('#status');
    assert.match(waiting, /\.idx/, `이제 무엇을 고르면 되는지 알려 줘야 합니다: ${waiting}`);
    assert.equal(
      await page.evaluate(() => document.getElementById('status').classList.contains('error')),
      false,
      '기다리는 중은 오류가 아닙니다',
    );

    // 2) 이어서 .idx 를 고른다 → 앞서 고른 .sub 과 짝이 맞아 트랙이 나와야 한다.
    await page.setInputFiles('#file', fixture('sample.idx'));
    await page.waitForFunction(
      () => document.querySelectorAll('#tracks .track').length === 1,
      { timeout: 30000 },
    );

    await page.click('#extract');
    await page.waitForFunction(
      () => document.querySelectorAll('#results .result').length === 1,
      { timeout: 300000 },
    );
    const produced = await page.evaluate(async () => {
      const link = document.querySelector('#results .result a');
      return { name: link.download, text: await (await fetch(link.href)).text() };
    });

    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');
    assert.equal(produced.name, 'sample.ko.srt');
    assert.match(produced.text, /-->/, 'SRT 가 만들어지지 않았습니다');
  });
});

test('VobSub: .idx 를 먼저 골라도 이어진다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  // 순서는 상관없어야 한다.
  await withPage(async (page) => {
    await page.setInputFiles('#file', fixture('sample.idx'));
    await page.waitForFunction(
      () => document.getElementById('status').classList.contains('waiting'),
      { timeout: 30000 },
    );
    const waiting = await page.textContent('#status');
    assert.match(waiting, /\.sub/, `이제 무엇을 고르면 되는지 알려 줘야 합니다: ${waiting}`);

    await page.setInputFiles('#file', fixture('sample.sub'));
    await page.waitForFunction(
      () => document.querySelectorAll('#tracks .track').length === 1,
      { timeout: 30000 },
    );
  });
});

/**
 * 자막이 많이 든 파일에서 고르고 받는 화면.
 *
 * 실제로 쓰는 블루레이 리믹스에는 자막이 28개씩 들어 있다. 그런 파일을 열었을
 * 때 하나씩 눌러야 하거나, 뽑은 뒤에 또 하나씩 받아야 하면 폰에서는 쓸 수가
 * 없다. 여기서 보는 것은 그 화면이 실제로 손에 맞는가다.
 */
test('자막이 많으면 스스로 고르지 않고, 전체 선택·언어별 고르기가 듣는다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page, pageErrors) => {
    await page.setInputFiles('#file', fixture('many.mkv'));
    await page.waitForFunction(
      () => document.querySelectorAll('#tracks .track').length === 8,
      { timeout: 30000 },
    );

    const checked = () => page.evaluate(
      () => document.querySelectorAll('#tracks input[type="checkbox"]:checked').length,
    );

    // 많으면 스스로 다 골라 두지 않는다 — 두 개만 받고 싶은 사람이 훨씬 많다.
    assert.equal(await checked(), 0, '자막이 많은데도 스스로 골라 두었습니다');
    assert.equal(await page.textContent('#trackCount'), '자막 8개 중 0개');
    assert.ok(await page.isDisabled('#selectNone'), '고른 게 없으면 전체 해제는 눌리지 않아야 합니다');

    await page.click('#selectAll');
    assert.equal(await checked(), 8);
    assert.equal(await page.textContent('#trackCount'), '자막 8개 중 8개');

    await page.click('#selectNone');
    assert.equal(await checked(), 0);

    // 언어 알약: 한국어 하나만 집어낸다.
    await page.click('#langChips button[data-lang="KOR"]');
    assert.equal(await checked(), 1, '언어로 고르면 그 언어만 골라져야 합니다');
    assert.equal(
      await page.getAttribute('#langChips button[data-lang="KOR"]', 'aria-pressed'),
      'true',
    );

    await page.click('#selectAll');
    await page.click('#extract');
    await page.waitForFunction(
      () => document.querySelectorAll('#results .result').length === 8,
      { timeout: 300000 },
    );
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');
    assert.equal(await page.textContent('#resultCount'), '8개 중 8개 선택');
    assert.equal(await page.textContent('#downloadZip'), '8개 한 번에 받기 (zip)');

    await page.click('#resultNone');
    assert.ok(await page.isDisabled('#downloadZip'), '고른 게 없으면 받기는 눌리지 않아야 합니다');

    // 세 개만 골라 한 번에 받는다.
    for (const index of [0, 2, 5]) {
      await page.check(`#results .result:nth-child(${index + 1}) input[type="checkbox"]`);
    }
    assert.equal(await page.textContent('#downloadZip'), '3개 한 번에 받기 (zip)');

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#downloadZip'),
    ]);
    // 이름이 그대로 남아야 한다. 한글이 섞이면 크로뮴이 이름을 통째로 버리고
    // 확장자 없는 'download' 로 저장해 버리는 환경이 있다.
    assert.equal(download.suggestedFilename(), 'many.subtitles-3.zip');

    const saved = join(tmpdir(), `subex-${Date.now()}.zip`);
    await download.saveAs(saved);
    try {
      const names = execFileSync('python3', ['-c', [
        'import sys, zipfile',
        'z = zipfile.ZipFile(sys.argv[1])',
        'assert z.testzip() is None',
        'print("\\n".join(z.namelist()))',
      ].join('\n'), saved], { encoding: 'utf8' }).trim().split('\n');
      assert.equal(names.length, 3, `묶인 파일: ${names.join(', ')}`);
      assert.deepEqual(names, ['many.eng.sdh.srt', 'many.jpn.forced.srt', 'many.spa.srt']);
    } finally {
      rmSync(saved, { force: true });
    }
  });
});

/**
 * 화면을 따라다니는 실행 막대.
 *
 * 자막이 28개인 파일에서는 추출 단추가 목록 맨 끝에 있어, 작은 폰에서 4화면을
 * 내려가야 닿았다. 누른 뒤에도 진행 막대가 페이지 맨 위에 있어 아무 일도
 * 일어나지 않는 것처럼 보였다.
 */
test('추출 단추가 화면을 따라다니고, 진행과 결과도 눈앞에서 보인다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page, pageErrors) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.setInputFiles('#file', fixture('many.mkv'));
    await page.waitForFunction(
      () => document.querySelectorAll('#tracks .track').length === 8,
      { timeout: 30000 },
    );

    const seen = (selector) => page.evaluate((selector) => {
      const box = document.querySelector(selector).getBoundingClientRect();
      return box.top >= 0 && box.bottom <= window.innerHeight;
    }, selector);

    // 맨 위에 있어도 단추가 보여야 한다. (목록이 한 화면보다 길다는 전제)
    await page.evaluate(() => window.scrollTo(0, 0));
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollHeight > window.innerHeight * 1.5),
      '이 시험은 목록이 한 화면보다 길어야 뜻이 있습니다',
    );
    assert.ok(await seen('#extract'), '맨 위에서 추출 단추가 화면 밖입니다');

    // 목록 한가운데에서도 보여야 한다.
    await page.evaluate(() => window.scrollTo(0, 600));
    assert.ok(await seen('#extract'), '목록 가운데에서 추출 단추가 화면 밖입니다');

    // 맨 아래까지 내리면 막대가 제자리로 돌아가 마지막 트랙을 가리지 않는다.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.click('#tracks .track:last-child input');
    assert.equal(
      await page.evaluate(() => document.querySelectorAll('#tracks input:checked').length),
      1,
      '막대가 마지막 트랙을 가려 누를 수 없습니다',
    );

    // 돌아가는 동안 단추에 진행이 적힌다. 누르기 전에 지켜볼 준비를 해 둔다.
    await page.click('#selectAll');
    await page.evaluate(() => {
      window.__labels = [];
      const button = document.getElementById('extract');
      new MutationObserver(() => window.__labels.push(button.textContent))
        .observe(button, { childList: true, characterData: true, subtree: true });
    });
    await page.click('#extract');
    await page.waitForFunction(
      () => document.querySelectorAll('#results .result').length === 8,
      { timeout: 300000 },
    );
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');

    const labels = await page.evaluate(() => window.__labels);
    assert.ok(
      labels.some((text) => text.startsWith('추출 중…')),
      `단추에 진행이 적히지 않았습니다: ${labels.join(' / ')}`,
    );
    assert.equal(await page.textContent('#extract'), '선택한 자막 추출', '끝나면 원래 이름으로 돌아와야 합니다');
    assert.ok(
      await page.evaluate(() => document.getElementById('extractBar').hidden),
      '끝났는데 진행선이 남아 있습니다',
    );

    // 다 되면 결과로 데려다 주고, 받기 단추도 눈앞에 있다.
    await page.waitForFunction(() => {
      const box = document.getElementById('downloadZip').getBoundingClientRect();
      return box.top >= 0 && box.bottom <= window.innerHeight;
    }, { timeout: 10000 });
  });
});

/**
 * 무슨 파일을 열었는지 화면에 남아 있어야 한다.
 *
 * 예전에는 파일 이름이 상태 글에 잠깐 스쳤다가 '자막 트랙 28개를 찾았습니다' 로
 * 덮여 사라졌다. 화면을 찍어 놓고 보면 어느 영상에서 뽑은 자막인지 알 수 없었다.
 */
test('연 파일 이름이 화면에 남는다 — DVD 자막은 두 파일 다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page) => {
    await page.setInputFiles('#file', fixture('many.mkv'));
    await page.waitForFunction(
      () => document.querySelectorAll('#tracks .track').length === 8,
      { timeout: 30000 },
    );
    assert.equal(await page.textContent('#openName'), 'many.mkv');
    assert.match(await page.textContent('#openMeta'), /^\d+(\.\d)?(B|KB|MB|GB)$/);
    assert.ok(await page.isHidden('#dropEmpty'), '파일을 열었으면 안내 문구는 감춘다');

    // 트랙을 다 찾은 뒤에도 이름이 남아 있어야 한다(상태 글에 덮이지 않는다).
    assert.match(await page.textContent('#status'), /자막 트랙 8개/);
    assert.equal(await page.textContent('#openName'), 'many.mkv');

    // DVD 자막은 .idx 와 .sub 이 짝이므로 둘 다 적는다.
    await page.setInputFiles('#file', [fixture('sample.idx'), fixture('sample.sub')]);
    await page.waitForFunction(
      () => document.getElementById('openName').textContent.includes('.idx'),
      { timeout: 30000 },
    );
    assert.equal(await page.textContent('#openName'), 'sample.sub + sample.idx');
  });
});

/**
 * 미리보기에 시작 시각을 붙인다.
 *
 * 대사만 늘어놓으면 영상의 어느 대목인지 알 수 없고, 어디까지가 자막 하나인지도
 * 구별되지 않았다 — 두 줄짜리 자막 하나가 자막 두 개처럼 보였다.
 */
test('미리보기가 자막마다 시작 시각을 앞에 붙인다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page, pageErrors) => {
    await page.setInputFiles('#file', fixture('many.mkv'));
    await page.waitForFunction(
      () => document.querySelectorAll('#tracks .track').length === 8,
      { timeout: 30000 },
    );
    await page.click('#langChips button[data-lang="KOR"]');
    await page.click('#extract');
    await page.waitForFunction(
      () => document.querySelectorAll('#results .result').length === 1,
      { timeout: 300000 },
    );
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');

    const times = await page.$$eval('#results .preview .at', (els) => els.map((el) => el.textContent));
    const lines = await page.$$eval('#results .preview .line', (els) => els.map((el) => el.textContent));

    // 자막이 셋뿐인 자료다. 시각은 자막 파일 안과 똑같이 쉼표로 적는다.
    assert.deepEqual(times, ['00:00:01,000', '00:00:04,000', '00:00:07,000']);
    assert.equal(lines.length, times.length, '시각과 대사의 개수가 다릅니다');

    // 두 줄짜리 자막은 한 덩어리로 남는다 — 두 개로 쪼개지지 않는다.
    assert.equal(lines[0], 'Hello world\nsecond line');
    assert.equal(lines[1], '안녕하세요 자막입니다');
  });
});

/** 폴더 고르기 창을 흉내 낸다. 진짜 창은 브라우저 것이라 시험에서 열 수 없다. */
const FAKE_PICKER = `
  window.__written = {};
  window.__permissionAsked = 0;
  window.showDirectoryPicker = async () => ({
    name: '자막모음',
    queryPermission: async () => 'prompt',
    requestPermission: async () => { window.__permissionAsked += 1; return 'granted'; },
    getFileHandle: async (name) => ({
      createWritable: async () => ({
        write: async (text) => { window.__written[name] = text; },
        close: async () => {},
      }),
    }),
  });
`;

/**
 * 고른 폴더에 바로 쓴다.
 *
 * 브라우저에 맡기면 '다운로드' 폴더에 떨어지고, 폰에서는 그걸 다시 찾아
 * 들어가야 한다. 폴더를 한 번 골라 두면 그 뒤로는 거기에 바로 쓴다.
 */
test('폴더를 고르면 zip 으로 묶지 않고 그 폴더에 파일 그대로 쓴다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page, pageErrors) => {
    await page.setInputFiles('#file', fixture('many.mkv'));
    await page.waitForFunction(
      () => document.querySelectorAll('#tracks .track').length === 8,
      { timeout: 30000 },
    );
    await page.click('#langChips button[data-lang="KOR"]');
    await page.click('#langChips button[data-lang="ENG"]');
    await page.click('#extract');
    await page.waitForFunction(
      () => document.querySelectorAll('#results .result').length === 2,
      { timeout: 300000 },
    );

    // 고르기 전에는 브라우저 기본이고, 단추는 예전 그대로다.
    assert.ok(await page.isVisible('#saveTo'), '폴더를 고를 수 있는 브라우저입니다');
    assert.equal(await page.textContent('#saveDirName'), '브라우저 기본(다운로드 폴더)');
    assert.equal(await page.textContent('#downloadZip'), '2개 한 번에 받기 (zip)');
    assert.ok(await page.isHidden('#clearDir'));

    await page.click('#pickDir');
    await page.waitForFunction(() => document.getElementById('saveDirName').textContent === '자막모음');
    assert.equal(await page.textContent('#pickDir'), '바꾸기');
    assert.ok(await page.isVisible('#clearDir'));
    assert.equal(await page.textContent('#downloadZip'), '2개 폴더에 저장', 'zip 으로 묶을 이유가 없습니다');

    await page.click('#downloadZip');
    await page.waitForFunction(() => Object.keys(window.__written).length === 2, { timeout: 10000 });
    const written = await page.evaluate(() => window.__written);
    assert.deepEqual(Object.keys(written).sort(), ['many.eng.sdh.srt', 'many.kor.srt']);
    // 내용은 내려받았을 때와 같아야 한다.
    assert.equal(written['many.eng.sdh.srt'], readFileSync(fixture('expected.eng.srt'), 'utf8'));
    assert.match(await page.textContent('#status'), /'자막모음' 폴더에 2개를 저장했습니다/);
    // 단추는 화면 아래에 있다. 누른 자리에서도 보여야 한다.
    assert.equal(await page.textContent('#resultCount'), "'자막모음' 폴더에 저장함");
    assert.equal(await page.evaluate(() => window.__permissionAsked), 1, '허락은 한 번만 묻습니다');

    // 항목마다 있는 '내려받기' 도 같은 폴더로 간다.
    await page.evaluate(() => { window.__written = {}; });
    await page.click('#results .result:first-child a');
    await page.waitForFunction(() => Object.keys(window.__written).length === 1, { timeout: 10000 });
    assert.deepEqual(Object.keys(await page.evaluate(() => window.__written)), ['many.eng.sdh.srt']);

    // 기본으로 되돌리면 다시 zip 이다.
    await page.click('#clearDir');
    await page.waitForFunction(
      () => document.getElementById('saveDirName').textContent === '브라우저 기본(다운로드 폴더)',
    );
    assert.equal(await page.textContent('#downloadZip'), '2개 한 번에 받기 (zip)');
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');
  }, { prepare: (page) => page.addInitScript(FAKE_PICKER) });
});

test('폴더를 못 고르는 브라우저에서는 그 줄을 아예 보여 주지 않는다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  // 사파리·파이어폭스에는 이 기능이 없다. 그 경우를 흉내 낸다.
  await withPage(async (page, pageErrors) => {
    await page.setInputFiles('#file', fixture('many.mkv'));
    await page.waitForFunction(
      () => document.querySelectorAll('#tracks .track').length === 8,
      { timeout: 30000 },
    );
    await page.click('#langChips button[data-lang="KOR"]');
    await page.click('#extract');
    await page.waitForFunction(
      () => document.querySelectorAll('#results .result').length === 1,
      { timeout: 300000 },
    );
    assert.ok(await page.isHidden('#saveTo'), '못 하는 일을 보여 주면 안 됩니다');
    assert.equal(await page.textContent('#downloadZip'), '선택한 것 받기');

    // 그래도 받는 데는 지장이 없어야 한다.
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#downloadZip'),
    ]);
    assert.equal(download.suggestedFilename(), 'many.kor.srt');
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');
  }, { prepare: (page) => page.addInitScript('delete window.showDirectoryPicker;') });
});

/**
 * 진짜 파일 시스템 구현으로 한 번 더 본다.
 *
 * 위 시험은 폴더 손잡이를 우리가 흉내 낸 것이라, 우리 흉내가 브라우저 규격과
 * 어긋나 있으면 통과해도 실제로는 안 될 수 있다. 여기서는 브라우저가 진짜로
 * 만들어 주는 FileSystemDirectoryHandle(원본 전용 파일 시스템)을 쓴다 —
 * 창을 띄우는 부분만 대신하고, 파일을 만들고 쓰는 길은 전부 진짜다.
 */
const REAL_HANDLE_PICKER = `
  window.showDirectoryPicker = async () =>
    (await navigator.storage.getDirectory()).getDirectoryHandle('자막모음', { create: true });
`;

test('진짜 폴더 손잡이로도 파일이 그대로 쓰이고, 다시 열어도 그 폴더를 기억한다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page, pageErrors) => {
    await page.setInputFiles('#file', fixture('many.mkv'));
    await page.waitForFunction(
      () => document.querySelectorAll('#tracks .track').length === 8,
      { timeout: 30000 },
    );
    await page.click('#langChips button[data-lang="KOR"]');
    await page.click('#extract');
    await page.waitForFunction(
      () => document.querySelectorAll('#results .result').length === 1,
      { timeout: 300000 },
    );

    await page.click('#pickDir');
    await page.waitForFunction(() => document.getElementById('saveDirName').textContent === '자막모음');
    await page.click('#downloadZip');
    await page.waitForFunction(
      () => document.getElementById('status').textContent.includes('폴더에 1개를 저장'),
      { timeout: 10000 },
    );

    // 브라우저가 실제로 만든 파일을 다시 읽어 본다.
    const saved = await page.evaluate(async () => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('자막모음');
      const file = await (await dir.getFileHandle('many.kor.srt')).getFile();
      return { name: file.name, text: await file.text() };
    });
    assert.equal(saved.name, 'many.kor.srt');

    // 폴더에 쓴 것과 그냥 내려받았을 때의 내용이 같아야 한다.
    const asDownloaded = await page.evaluate(async () => {
      const link = document.querySelector('#results .result a');
      return (await fetch(link.href)).text();
    });
    assert.equal(saved.text, asDownloaded, '폴더에 쓴 내용이 내려받은 것과 다릅니다');
    assert.match(saved.text, /^1\n00:00:01,000 --> 00:00:03,500\n/, 'SRT 모양이 아닙니다');

    // 창을 닫았다 열어도 폴더를 기억해야 한다(IndexedDB 에 담아 둔다).
    await page.reload();
    await page.waitForFunction(
      () => document.getElementById('saveDirName').textContent === '자막모음',
      { timeout: 10000 },
    );
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');
  }, { prepare: (page) => page.addInitScript(REAL_HANDLE_PICKER) });
});

/**
 * 목록이 우리말로 읽히는지, 자막 종류가 보이는지.
 *
 * 'ko', 'en' 같은 코드만으로는 무엇을 뽑는지 알 수 없었다. 영어 자막이 다섯
 * 개씩 들어 있는 파일에서는 더더욱 그렇다.
 */
test('트랙 목록이 우리말 언어 이름과 자막 종류를 보여 준다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page, pageErrors) => {
    await page.setInputFiles('#file', fixture('many.mkv'));
    await page.waitForFunction(
      () => document.querySelectorAll('#tracks .track').length === 8,
      { timeout: 30000 },
    );

    const titles = await page.$$eval('#tracks .track-title', (els) =>
      els.map((el) => el.firstChild.textContent.trim()));
    assert.deepEqual(titles, [
      '#0 영어 · SubRip', '#1 한국어 · SubRip', '#2 일본어 · SubRip', '#3 프랑스어 · SubRip',
      '#4 독일어 · SubRip', '#5 스페인어 · SubRip', '#6 중국어 · SubRip', '#7 언어 미지정 · SubRip',
    ]);

    // 자막 종류는 파일에 적힌 트랙에만 붙는다.
    const badges = await page.$$eval('#tracks .track', (els) =>
      els.map((el) => [...el.querySelectorAll('.badge')].map((b) => b.textContent).join('/')));
    assert.deepEqual(badges, ['청각장애인용', '기본', '강제', '', '', '', '', '']);

    // 만든 사람이 붙여 둔 이름도 그대로 — 한글 이름이 깨지지 않아야 한다.
    const given = await page.$$eval('#tracks .track-given', (els) => els.map((el) => el.textContent));
    assert.deepEqual(given, ['English SDH', '한국어 (오역 수정)', 'Forced (Signs)']);

    // 언어 알약도 우리말로.
    const chips = await page.$$eval('#langChips button', (els) => els.map((el) => el.textContent));
    assert.deepEqual(chips, [
      '영어 1', '한국어 1', '일본어 1', '프랑스어 1',
      '독일어 1', '스페인어 1', '중국어 1', '언어 미지정 1',
    ]);
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');
  });
});

/** 저장할 곳을 고르는 창을 흉내 낸다. 브라우저가 진짜로 만들어 주는 손잡이를 쓴다. */
const FAKE_SAVE_PICKER = `
  window.showSaveFilePicker = async ({ suggestedName }) => {
    window.__savedAs = suggestedName;
    const root = await navigator.storage.getDirectory();
    return root.getFileHandle('trimmed.mkv', { create: true });
  };
`;

/**
 * 영상에서 자막을 빼기.
 *
 * 쓰는 길은 브라우저가 진짜로 만들어 주는 FileSystemWritableFileStream 이다 —
 * 우리가 흉내 낸 것이 아니라서, 우리 쪽 이해가 틀렸으면 여기서 드러난다.
 */
test('고른 자막을 영상에서 빼고, 나머지는 그대로 남는다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page, pageErrors) => {
    await page.setInputFiles('#file', fixture('many.mkv'));
    await page.waitForFunction(
      () => document.querySelectorAll('#tracks .track').length === 8,
      { timeout: 30000 },
    );

    // 빼는 일은 추출이 아니라 편집에서 한다.
    await page.click('#modeEdit');
    assert.ok(await page.isDisabled('#fixSave'), '바꾼 게 없으면 눌리지 않아야 합니다');
    await page.uncheck('#fixTracks .fix-head:has-text("일본어") input');
    await page.click('#fixSave');
    await page.waitForFunction(
      () => document.getElementById('status').textContent.includes('저장했습니다'),
      { timeout: 120000 },
    );
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');
    assert.match(await page.evaluate(() => window.__savedAs), /\.edited\.mkv$/);

    // 브라우저가 실제로 쓴 파일을 다시 읽어 본다.
    const checked = await page.evaluate(async () => {
      const { listSubtitleTracks } = await import('./src/mkv.js');
      const root = await navigator.storage.getDirectory();
      const file = await (await root.getFileHandle('trimmed.mkv')).getFile();
      const { tracks } = await listSubtitleTracks(file);
      return { size: file.size, languages: tracks.map((track) => track.language) };
    });
    const source = readFileSync(fixture('many.mkv'));
    assert.equal(checked.size, source.length, '크기가 달라지면 이 방식의 전제가 깨진 것입니다');
    assert.deepEqual(checked.languages, ['eng', 'kor', 'fra', 'deu', 'spa', 'chi', 'und']);
  }, { prepare: (page) => page.addInitScript(FAKE_SAVE_PICKER) });
});

test('추출과 편집은 한 번에 한쪽만 보인다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page) => {
    assert.ok(await page.isHidden('#modes'), '파일을 열기 전에는 고를 일이 없다');
    await page.setInputFiles('#file', fixture('sample.mp4'));
    await page.waitForFunction(
      () => document.querySelectorAll('#tracks .track').length === 2,
      { timeout: 30000 },
    );
    assert.ok(await page.isVisible('#extract'));
    assert.ok(await page.isHidden('#fixSave'));

    await page.click('#modeEdit');
    assert.ok(await page.isHidden('#extract'));
    assert.ok(await page.isVisible('#fixSave'));

    // 편집에 적어 둔 것은 추출로 가도 남고, 탭이 몇 가지인지 말해 준다.
    await page.uncheck('#fixTracks .fix-head input >> nth=1');
    await page.keyboard.press('Escape');
    await page.focus('#modeEdit');
    await page.keyboard.press('ArrowLeft');
    assert.ok(await page.isVisible('#extract'), '화살표로도 옮겨 가야 한다');
    assert.equal(await page.textContent('#editCount'), '1');
  }, { prepare: (page) => page.addInitScript(FAKE_SAVE_PICKER) });
});

/**
 * 아이폰 — 파일에 직접 쓰는 길이 없는 브라우저.
 *
 * iOS 는 사파리든 그 안의 크롬이든 속이 모두 WebKit 이라 File System Access 가
 * 없다. 그래도 자막은 뺄 수 있어야 한다 — 평소처럼 내려받는 길로 간다.
 */
test('저장 창이 없는 브라우저에서는 평소처럼 내려받는다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page, pageErrors) => {
    await page.setInputFiles('#file', fixture('many.mkv'));
    await page.waitForFunction(
      () => document.querySelectorAll('#tracks .track').length === 8,
      { timeout: 30000 },
    );
    await page.click('#modeEdit');
    await page.uncheck('#fixTracks .fix-head:has-text("일본어") input');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#fixSave'),
    ]);
    assert.equal(download.suggestedFilename(), 'many.edited.mkv');
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');

    const saved = join(tmpdir(), `subex-trim-${Date.now()}.mkv`);
    await download.saveAs(saved);
    try {
      const source = readFileSync(fixture('many.mkv'));
      const out = readFileSync(saved);
      assert.equal(out.length, source.length, '크기가 달라지면 이 방식의 전제가 깨진 것입니다');

      // 내려받은 파일을 다시 읽어 트랙이 빠졌는지 본다.
      const languages = await page.evaluate(async (bytes) => {
        const { listSubtitleTracks } = await import('./src/mkv.js');
        const file = new File([new Uint8Array(bytes)], 'out.mkv');
        return (await listSubtitleTracks(file)).tracks.map((track) => track.language);
      }, [...out]);
      assert.deepEqual(languages, ['eng', 'kor', 'fra', 'deu', 'spa', 'chi', 'und']);
    } finally {
      rmSync(saved, { force: true });
    }
  }, { prepare: (page) => page.addInitScript('delete window.showSaveFilePicker;') });
});

/**
 * 앞부분 잘라내기 — 진짜 브라우저에서.
 *
 * 바이트가 실제로 움직이는 조작이라, 위치 값이 한 군데만 어긋나도 영상이 못 쓰게
 * 된다. 브라우저가 진짜로 만들어 주는 쓰기 통로로 끝까지 내보내 보고 다시 읽는다.
 */
test('앞부분을 잘라내면 길이가 줄고 자막이 당겨진다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page, pageErrors) => {
    await page.setInputFiles('#file', fixture('clips.mkv'));
    await page.waitForFunction(
      () => document.querySelectorAll('#tracks .track').length === 2,
      { timeout: 30000 },
    );
    await page.click('#modeEdit');
    assert.ok(await page.isVisible('#fixSection'), 'MKV 인데 잘라내기 칸이 없습니다');

    await page.fill('#cutAt', '10');
    await page.click('#fixSave');
    await page.waitForFunction(
      () => document.getElementById('status').textContent.includes('저장했습니다'),
      { timeout: 120000 },
    );
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');
    assert.match(await page.evaluate(() => window.__savedAs), /\.edited\.mkv$/);

    const checked = await page.evaluate(async () => {
      const { listSubtitleTracks, readSamplesForTracks } = await import('./src/mkv.js');
      const root = await navigator.storage.getDirectory();
      const file = await (await root.getFileHandle('trimmed.mkv')).getFile();
      const { tracks, timestampScale } = await listSubtitleTracks(file);
      const korean = tracks.find((track) => track.language === 'kor');
      const samples = (await readSamplesForTracks(file, [korean.trackNumber], timestampScale))
        .get(korean.trackNumber).samples;
      return { size: file.size, languages: tracks.map((x) => x.language), first: samples[0]?.startMs };
    });

    const source = readFileSync(fixture('clips.mkv'));
    assert.ok(checked.size < source.length, '잘랐는데 작아지지 않았습니다');
    assert.deepEqual(checked.languages, ['kor', 'eng'], '트랙이 사라졌습니다');
    assert.equal(checked.first, 0, '첫 자막이 0 초에서 시작해야 합니다');
  }, { prepare: (page) => page.addInitScript(FAKE_SAVE_PICKER) });
});

test('시간이 아닌 것을 적으면 자르지 않고 알려 준다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page) => {
    await page.setInputFiles('#file', fixture('clips.mkv'));
    await page.waitForFunction(
      () => document.querySelectorAll('#tracks .track').length === 2,
      { timeout: 30000 },
    );
    await page.click('#modeEdit');
    await page.fill('#cutAt', '한참');
    await page.click('#fixSave');
    await page.waitForFunction(
      () => document.getElementById('status').classList.contains('error'),
      { timeout: 10000 },
    );
    assert.match(await page.textContent('#status'), /1:30/);
    // 아무것도 만들지 않아야 한다.
    assert.equal(await page.evaluate(() => window.__savedAs ?? null), null);
  }, { prepare: (page) => page.addInitScript(FAKE_SAVE_PICKER) });
});

/**
 * 자막이 하나도 없는 영상.
 *
 * '자막이 없다' 와 '우리가 못 읽었다' 는 전혀 다른 일인데 화면이 똑같으면 가릴 수
 * 없다. 그리고 자막이 없다고 해서 **영상 자르기까지 사라지면 안 된다** — 실제로
 * 그렇게 보이는 일이 있었다.
 */
test('자막이 없어도 무엇을 찾았는지 알려 주고, 잘라내기는 그대로 쓸 수 있다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page, pageErrors) => {
    await page.setInputFiles('#file', fixture('nosubs.mkv'));
    await page.waitForFunction(
      () => document.getElementById('status').textContent.includes('자막 트랙이 없습니다'),
      { timeout: 30000 },
    );
    const status = await page.textContent('#status');
    // 영상·소리를 찾았다면 읽기는 제대로 된 것이다. 그 사실이 화면에 있어야 한다.
    assert.match(status, /MKV/);
    assert.match(status, /영상 1/);
    assert.match(status, /소리 1/);

    assert.ok(await page.isHidden('#trackSection'), '자막이 없으면 트랙 칸은 감춘다');
    await page.click('#modeEdit');
    assert.ok(await page.isVisible('#fixSection'), '자막이 없어도 잘라내기는 쓸 수 있어야 합니다');
    await page.fill('#cutEnd', '1');
    assert.ok(!(await page.isDisabled('#fixSave')));
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');
  }, { prepare: (page) => page.addInitScript(FAKE_SAVE_PICKER) });
});

/**
 * 이름은 `.mkv` 인데 속은 MP4 인 파일.
 *
 * 실제로 이런 배포본이 있고, 이것 때문에 한참 헤맸다. 이름만 믿으면 MKV 에서만
 * 되는 기능이 **말없이 사라져** 고장으로 보인다. 화면이 까닭을 말해야 한다.
 */
test('이름과 속이 다르면 그렇다고 말해 준다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page, pageErrors) => {
    await page.setInputFiles('#file', fixture('mislabelled.mkv'));
    await page.waitForFunction(
      () => document.getElementById('status').textContent.includes('찾았습니다'),
      { timeout: 30000 },
    );

    // 파일 카드에 속을 적는다 — 가장 먼저 눈이 가는 자리다.
    assert.match(await page.textContent('#openMeta'), /속은 MP4/);

    // 속이 MP4 라도 잘라내기는 된다. 칸이 그대로 쓸 수 있어야 한다.
    await page.click('#modeEdit');
    assert.ok(await page.isVisible('#fixSection'), '칸을 통째로 감추면 고장으로 보입니다');
    assert.ok(await page.isVisible('#cutAt'), 'MP4 도 자를 수 있으니 입력 칸이 있어야 합니다');
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');
  }, { prepare: (page) => page.addInitScript(FAKE_SAVE_PICKER) });
});

test('자막이 없을 때 무엇으로 읽었는지 적는다 — MP4 도', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  // '자막이 없는 영상' 과 '우리가 못 읽은 영상' 을 화면에서 가릴 수 있어야 한다.
  await withPage(async (page) => {
    await page.setInputFiles('#file', fixture('nosubs.mp4'));
    await page.waitForFunction(
      () => document.getElementById('status').textContent.includes('없습니다'),
      { timeout: 30000 },
    );
    assert.match(await page.textContent('#status'), /\(MP4\)/);
  }, { prepare: (page) => page.addInitScript(FAKE_SAVE_PICKER) });
});

/**
 * MP4 앞부분 잘라내기 — 진짜 브라우저에서.
 *
 * MKV 와 달리 MP4 는 조각 표(moov)를 통째로 다시 짜는 일이라, 가늠이 한 군데만
 * 어긋나도 못 쓰게 된다. 끝까지 내보내 보고, 나온 파일을 **다시 읽어** 자막
 * 시각까지 맞춰 본다.
 */
test('MP4 도 앞부분을 잘라내면 길이가 줄고 자막이 당겨진다', { timeout: 300000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page, pageErrors) => {
    await page.setInputFiles('#file', fixture('clips.mp4'));
    await page.waitForFunction(
      () => document.querySelectorAll('#tracks .track').length === 1,
      { timeout: 30000 },
    );
    await page.click('#modeEdit');
    assert.ok(await page.isVisible('#cutAt'), 'MP4 인데 잘라내기 칸을 쓸 수 없습니다');

    await page.fill('#cutAt', '10');
    await page.click('#fixSave');
    await page.waitForFunction(
      () => document.getElementById('status').textContent.includes('저장했습니다'),
      { timeout: 120000 },
    );
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');
    assert.match(await page.evaluate(() => window.__savedAs), /\.edited\.mp4$/);

    const checked = await page.evaluate(async () => {
      const { probeMp4 } = await import('./src/mp4.js');
      const root = await navigator.storage.getDirectory();
      const file = await (await root.getFileHandle('trimmed.mkv')).getFile();
      const probe = await probeMp4(file);
      return {
        size: file.size,
        languages: probe.tracks.map((track) => track.language),
        starts: probe.tracks[0].samples
          .filter((sample) => sample.size > 2)
          .map((sample) => Math.round(sample.startMs / 1000)),
      };
    });

    assert.ok(checked.size < readFileSync(fixture('clips.mp4')).length, '잘랐는데 작아지지 않았습니다');
    assert.deepEqual(checked.languages, ['kor'], '자막 트랙이 사라졌습니다');
    assert.deepEqual(checked.starts, [0, 5, 10, 15], `자막 시각이 어긋납니다: ${checked.starts}`);
  }, { prepare: (page) => page.addInitScript(FAKE_SAVE_PICKER) });
});

/**
 * 「이 파일에 뭐가 들었나」 — 1단계.
 *
 * 자막만 보여 주던 때와 달리 영상·소리·챕터·첨부·적힌 것까지 다 보여 준다.
 * 여기서 못 박는 것은 **값이 맞나** 와 **종류가 색으로 갈리나** 둘이다.
 */
test('연 파일의 속을 다 보여 준다 — 트랙·챕터·첨부·적힌 것', { timeout: 120000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page, pageErrors) => {
    await page.setInputFiles('#file', fixture('loaded.mkv'));
    await page.waitForFunction(() => !document.getElementById('insideSection').hidden,
      { timeout: 30000 });
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');

    assert.equal(await page.textContent('#fileTitle'), '속이 꽉 찬 시험본');
    assert.match(await page.textContent('#fileFacts'), /^MKV · 0:06 · \d+KB$/);
    assert.equal(await page.textContent('#fileParts'), '영상 1 · 소리 1 · 자막 2 · 챕터 3 · 첨부 2');
    assert.match(await page.textContent('#fileMade'), /mkvmerge/);

    // 트랙 줄. 이름·코덱·됨됨이가 한 줄에 같이 보여야 한다.
    const rows = await page.evaluate(() => [...document.querySelectorAll('#partList .row')].map((row) => ({
      kind: [...row.querySelector('.tile').classList].filter((name) => name !== 'tile').join(''),
      title: row.querySelector('.row-title span').textContent,
      detail: row.querySelector('.row-detail')?.textContent ?? '',
      badges: [...row.querySelectorAll('.badge')].map((badge) => badge.textContent),
    })));
    assert.equal(rows.length, 4);
    // **종류는 색으로 갈린다** — OLO 세계관의 못. 네 줄이 네 색이어야 한다.
    assert.deepEqual(rows.map((row) => row.kind), ['video', 'audio', 'text', 'text']);
    assert.deepEqual(rows.map((row) => row.title), ['본편 영상', '해설 음성', '한국어', 'English SDH']);
    assert.match(rows[0].detail, /H\.264 · 160×90 · 10fps/);
    assert.match(rows[1].detail, /AAC · 모노 · 8kHz/);
    assert.deepEqual(rows[3].badges, ['영어', '청각 장애인용']);

    // 챕터 — 시각과 이름.
    assert.equal(await page.textContent('#chapterCount'), '3개 중 3개 선택');
    assert.deepEqual(
      await page.evaluate(() => [...document.querySelectorAll('#chapterList .row')]
        .map((row) => `${row.querySelector('.row-detail').textContent} ${row.querySelector('.row-title span').textContent}`)),
      ['0:00 여는 장면', '0:02 가운데', '0:05 끝맺음'],
    );

    // 첨부 — 이름·종류·크기.
    assert.equal(await page.textContent('#attachSummary'), '첨부 2개');
    assert.deepEqual(
      await page.evaluate(() => [...document.querySelectorAll('#attachList .row-title span')]
        .map((node) => node.textContent)),
      ['NotoSans.ttf', 'cover.png'],
    );

    // 적힌 것 — 통계(BPS·DURATION·_STATISTICS_*)는 걸러 내고 사람이 적은 것만.
    assert.equal(await page.textContent('#tagSummary'), '적혀 있는 것 2가지');
    assert.deepEqual(
      await page.evaluate(() => [...document.querySelectorAll('#tagList .row-title')]
        .map((node) => node.textContent)),
      ['TITLE', 'ARTIST'],
    );
  });
});

test('그림 자막은 글자 자막과 다른 색으로 갈린다', { timeout: 120000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page) => {
    await page.setInputFiles('#file', fixture('sample.mkv'));
    await page.waitForFunction(() => document.querySelectorAll('#partList .row').length === 4,
      { timeout: 30000 });
    // 영상 · SRT · PGS · VobSub — 뒤 둘은 사진이라 다루는 법이 다르다.
    assert.deepEqual(
      await page.evaluate(() => [...document.querySelectorAll('#partList .tile')]
        .map((tile) => [...tile.classList].filter((name) => name !== 'tile').join(''))),
      ['video', 'text', 'picture', 'picture'],
    );
  });
});

test('첨부를 누르면 그 파일이 그대로 내려온다', { timeout: 120000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page) => {
    await page.setInputFiles('#file', fixture('loaded.mkv'));
    await page.waitForFunction(() => document.querySelectorAll('#attachList .row').length === 2,
      { timeout: 30000 });

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#attachList .row:first-child button'),
    ]);
    assert.equal(download.suggestedFilename(), 'NotoSans.ttf');

    const path = await download.path();
    const bytes = readFileSync(path);
    assert.equal(bytes.length, 20000, '글꼴이 통째로 내려오지 않았습니다');
    // TrueType 의 머리 네 바이트.
    assert.deepEqual([...bytes.subarray(0, 4)], [0x00, 0x01, 0x00, 0x00]);
  });
});

test('챕터를 글과 FFMETADATA 두 꼴로 꺼낸다', { timeout: 120000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page) => {
    await page.setInputFiles('#file', fixture('loaded.mkv'));
    await page.waitForFunction(() => document.querySelectorAll('#chapterList .row').length === 3,
      { timeout: 30000 });

    const [asText] = await Promise.all([
      page.waitForEvent('download'),
      page.evaluate(() => document.getElementById('chapterText').click()),
    ]);
    assert.equal(asText.suggestedFilename(), 'loaded.chapters.txt');
    assert.equal(
      readFileSync(await asText.path(), 'utf8'),
      '00:00:00.000\t여는 장면\n00:00:02.000\t가운데\n00:00:04.500\t끝맺음\n',
    );

    const [asMeta] = await Promise.all([
      page.waitForEvent('download'),
      page.evaluate(() => document.getElementById('chapterMeta').click()),
    ]);
    assert.equal(asMeta.suggestedFilename(), 'loaded.chapters.ffmetadata.txt');
    const meta = readFileSync(await asMeta.path(), 'utf8');
    assert.ok(meta.startsWith(';FFMETADATA1\n'), 'FFMETADATA 머리말이 없습니다');
    // 끝 시각이 비어 있으면 ffmpeg 이 그 장을 건너뛴다. 다음 장의 시작으로 메운다.
    assert.match(meta, /START=0\nEND=2000\ntitle=여는 장면/);
    assert.match(meta, /START=4500\nEND=6144\ntitle=끝맺음/);

    // 한꺼번에 풀고, 하나만 골라 받는다.
    await page.click('#chapterNone');
    assert.equal(await page.locator('#chapterList input:checked').count(), 0);
    assert.ok(await page.isDisabled('#chapterText'), '고른 게 없으면 받을 것도 없다');
    await page.click('#chapterList .row:nth-child(1) .row-title');
    assert.equal(await page.textContent('#chapterCount'), '3개 중 1개 선택');
    const [one] = await Promise.all([page.waitForEvent('download'), page.click('#chapterMeta')]);
    // 뒤의 장을 뺐어도 첫 장의 끝은 원래 자리(2초)다.
    assert.match(readFileSync(await one.path(), 'utf8'), /^;FFMETADATA1\n\n\[CHAPTER\]\n.*\nSTART=0\nEND=2000\ntitle=여는 장면\n$/);
    await page.click('#chapterAll');
    assert.equal(await page.textContent('#chapterCount'), '3개 중 3개 선택');
  });
});

test('속을 못 읽는 파일에서는 그 칸을 아예 열지 않는다', { timeout: 120000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page, pageErrors) => {
    await page.setInputFiles('#file', fixture('sample.sup'));
    await page.waitForFunction(() => document.querySelectorAll('#tracks .track').length === 1,
      { timeout: 30000 });
    // .sup 은 자막만 든 파일이라 그릇이랄 것이 없다. 빈 칸을 띄우지 않는다.
    assert.equal(await page.evaluate(() => document.getElementById('insideSection').hidden), true);
    assert.ok(await page.isHidden('#modes'), '편집할 것이 없으면 탭도 없다');
    assert.ok(await page.isVisible('#extract'));
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');
  });
});

/**
 * 소리 받기를 **화면에서** 눌러 본다.
 *
 * 엔진 시험은 다 통과하는데 화면 쪽이 없는 함수를 부르고 있던 적이 있다. 폴더에
 * 저장할 때와 실패를 알릴 때만 지나는 길이라 아무 시험에도 안 걸렸다.
 */
test('소리 트랙을 눌러서 받고, 폴더를 골라 뒀으면 거기에 쓴다', { timeout: 120000 }, async (t) => {
  if (!(await loadPlaywright())) return t.skip(skipReason);

  await withPage(async (page, pageErrors) => {
    await page.setInputFiles('#file', fixture('sound.mkv'));
    await page.waitForFunction(() => document.querySelectorAll('#audioList .row').length === 5,
      { timeout: 30000 });

    // Opus 는 그대로는 못 꺼내도 변환은 되므로 단추가 있다.
    assert.equal(await page.locator('#audioList .row-action').count(), 5);

    await page.click('#audioList .row:nth-child(1) .row-action');
    const panel = page.locator('#audioList .audio-panel');
    await panel.locator('input[value="original"]').check();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      panel.locator('button.primary').click(),
    ]);
    // 같은 언어가 둘이어도 안 겹치게 트랙 번호까지 붙는다.
    assert.equal(download.suggestedFilename(), 'sound.ko.track1.aac');
    assert.equal(readFileSync(await download.path()).length, 33062);
    // 다시 누르면 접힌다.
    await page.click('#audioList .row:nth-child(1) .row-action');
    assert.ok(await panel.isHidden());

    await page.evaluate(() => document.getElementById('pickDir').click());
    await page.waitForFunction(() => document.getElementById('saveDirName').textContent === '자막모음');
    await page.click('#audioList > .row:nth-child(3) .row-action');
    const second = page.locator('#audioList .audio-panel').nth(1);
    await second.locator('input[value="original"]').check();
    await second.locator('button.primary').click();
    await page.waitForFunction(() => document.querySelectorAll('.audio-summary')[1].textContent.includes('저장했습니다'),
      { timeout: 10000 });
    const size = await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle('자막모음');
      return (await (await folder.getFileHandle('sound.en.track2.ac3')).getFile()).size;
    });
    assert.equal(size, 48384);
    assert.deepEqual(pageErrors, [], '브라우저에서 오류가 났습니다');
  }, { prepare: (page) => page.addInitScript(REAL_HANDLE_PICKER) });
});
