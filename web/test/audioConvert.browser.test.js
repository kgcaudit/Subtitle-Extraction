// 소리 변환과 나누기를 진짜 브라우저에서 돌리고, 나온 파일을 ffmpeg 으로 검사한다.
//
// 시험본은 그 자리에서 만든다. 5초마다 1초씩 쉬는 소리라, 쉬는 곳에서 끊었는지
// 눈으로 셀 수 있다. ffmpeg·playwright·vendor 가 없으면 건너뛴다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const has = (name) => { try { execFileSync(name, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const vendorReady = existsSync(fileURLToPath(new URL('../vendor/mediabunny.js', import.meta.url)));
const playwright = await import('playwright').catch(() => null);
const skip = !(has('ffmpeg') && has('ffprobe') && vendorReady && playwright)
  && 'ffmpeg · playwright · vendor 가운데 없는 것이 있습니다';

const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
const probe = (path) => JSON.parse(execFileSync('ffprobe',
  ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path]));
/** 그 구간의 평균 크기(dB). */
const loudness = (path, from, length) => {
  const out = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(from), '-t', String(length), '-i', path,
    '-f', 'f32le', '-ac', '1', '-'], { maxBuffer: 1 << 28 });
  const data = new Float32Array(out.buffer.slice(out.byteOffset, out.byteOffset + out.length - (out.length % 4)));
  let sum = 0;
  for (const value of data) sum += value * value;
  return 10 * Math.log10(sum / data.length + 1e-12);
};
const seconds = (path) => Number(probe(path).format.duration);

/** 말하듯 4초 울리고 1초 쉰다. 가운데 채널에만 있다(영화의 대사처럼). */
const SPEECH = (length) => "aevalsrc='0.02*sin(2*PI*200*t)*lt(mod(t\\,5)\\,4)|0.02*sin(2*PI*210*t)*lt(mod(t\\,5)\\,4)|"
  + "0.5*sin(2*PI*(400+100*sin(2*PI*3*t))*t)*lt(mod(t\\,5)\\,4)|0|0|0'"
  + `:s=48000:c=5.1:d=${length}`;

test('소리 변환', { skip, timeout: 240000 }, async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'convert-'));
  const at = (name) => join(work, name);
  const { createStaticServer } = await import('../tools/serve.js');
  const server = createStaticServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await playwright.chromium.launch();

  /** 브라우저 안에서 변환하고 나온 파일들을 디스크에 적는다. */
  const convert = async (source, options, trackIndex = 0) => {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/index.html`);
    // 화면의 칸은 앱이 읽고 나면 비운다. 시험용 칸을 따로 둔다.
    await page.evaluate(() => { document.body.innerHTML = '<input type="file" id="probe">'; });
    await page.setInputFiles('#probe', source);
    const made = await page.evaluate(async ({ options, trackIndex }) => {
      const { readStructure } = await import('./src/structure.js');
      const { convertAudio } = await import('./src/audioConvert.js');
      const file = document.getElementById('probe').files[0];
      const structure = await readStructure(file);
      const track = structure.tracks.filter((one) => one.kind === 'audio')[trackIndex];
      const parts = [];
      const count = await convertAudio(file, track, {
        durationMs: structure.durationMs, ...options, usable: options.usable ?? Infinity,
        onPart: async ({ blob, from, to, encoding }) => {
          const bytes = new Uint8Array(await blob.arrayBuffer());
          let text = '';
          for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768));
          parts.push({ from, to, encoding, size: bytes.length, data: btoa(text) });
        },
      });
      return { count, parts };
    }, { options, trackIndex });
    await page.close();
    assert.deepEqual(errors, []);
    assert.equal(made.count, made.parts.length);
    return made.parts.map((part, index) => {
      const path = at(`${Math.random().toString(36).slice(2)}.${index}.${part.encoding.ext}`);
      writeFileSync(path, Buffer.from(part.data, 'base64'));
      return { ...part, path };
    });
  };

  t.after(async () => { await browser.close(); server.close(); rmSync(work, { recursive: true, force: true }); });

  ffmpeg('-f', 'lavfi', '-i', SPEECH(120), '-c:a', 'ac3', '-b:a', '384k', at('speech.mka'));

  await t.test('AC-3 5.1 을 모노 AAC 로 바꾸고, 쉬는 곳에서 나눈다', async () => {
    const usable = 400000;
    const parts = await convert(at('speech.mka'), { preset: 'speech', usable });
    assert.equal(parts.length, 3, `1분에 48만 바이트쯤이라 셋이어야 한다: ${parts.map((one) => one.size)}`);
    for (const part of parts) {
      assert.ok(part.size <= usable, `넘쳤다: ${part.size}`);
      const stream = probe(part.path).streams[0];
      assert.equal(stream.codec_name, 'aac');
      assert.equal(stream.channels, 1);
      assert.ok(Math.abs(seconds(part.path) - (part.to - part.from)) < 0.1);
    }
    // 이어 붙이면 빠진 데 없이 120초다.
    assert.equal(parts[0].from, 0);
    assert.equal(parts[1].from, parts[0].to);
    assert.ok(Math.abs(parts.at(-1).to - 120) < 0.1);
    // 끊은 자리는 모두 쉬는 1초(4~5초 자리) 안이다.
    for (const part of parts.slice(0, -1)) assert.ok(part.to % 5 > 4, `말하는 중에 끊었다: ${part.to}`);
    // 고르게 나뉜다 — 마지막만 자투리가 되지 않는다.
    assert.ok(parts.every((part) => part.to - part.from > 30));
  });

  await t.test('가운데 채널의 대사가 작아지지 않는다', async () => {
    const [part] = await convert(at('speech.mka'), { preset: 'speech' });
    const before = 20 * Math.log10(0.5 / Math.SQRT2);       // 원본 대사의 크기
    const after = loudness(part.path, 1, 2);
    assert.ok(after > before - 4, `원본 ${before.toFixed(1)}dB, 결과 ${after.toFixed(1)}dB`);
  });

  await t.test('스테레오로 바꾸면 대사가 양쪽에 같은 크기로 들어간다', async () => {
    const [part] = await convert(at('speech.mka'), { preset: 'listen' });
    assert.equal(probe(part.path).streams[0].channels, 2);
    for (const side of ['FL', 'FR']) {
      ffmpeg('-i', part.path, '-af', `pan=mono|c0=${side}`, at(`${side}.wav`));
    }
    assert.ok(Math.abs(loudness(at('FL.wav'), 1, 2) - loudness(at('FR.wav'), 1, 2)) < 0.5);
  });

  await t.test('Opus 로 바꾸고, 표본율이 다른 원본도 받아들인다', async () => {
    ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=500:sample_rate=44100:duration=20', '-c:a', 'flac', at('cd.mka'));
    const [part] = await convert(at('cd.mka'), { preset: 'small' });
    assert.equal(probe(part.path).streams[0].codec_name, 'opus');
    assert.ok(Math.abs(seconds(part.path) - 20) < 0.1, `길이: ${seconds(part.path)}`);
  });

  await t.test('늦게 시작하는 소리는 그만큼 조용히 채워 영상과 시각을 맞춘다', async () => {
    ffmpeg('-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=5:duration=12', '-itsoffset', '3', '-f', 'lavfi',
      '-i', 'sine=frequency=500:sample_rate=48000:duration=8', '-c:v', 'libx264', '-c:a', 'ac3', at('late.mkv'));
    const [part] = await convert(at('late.mkv'), { preset: 'speech' });
    assert.ok(loudness(part.path, 0.5, 2) < -60, '앞 3초는 조용해야 한다');
    assert.ok(loudness(part.path, 4, 2) > -30);
    assert.ok(Math.abs(seconds(part.path) - 11) < 0.15, `길이: ${seconds(part.path)}`);
  });

  await t.test('DTS 와 E-AC-3 도 푼다', async () => {
    ffmpeg('-f', 'lavfi', '-i', SPEECH(10), '-filter_complex', '[0:a]asplit[a][b]', '-map', '[a]', '-map', '[b]',
      '-c:a:0', 'dca', '-strict', '-2', '-b:a:0', '768k', '-c:a:1', 'eac3', at('two.mkv'));
    for (const index of [0, 1]) {
      const [part] = await convert(at('two.mkv'), { preset: 'speech' }, index);
      assert.ok(loudness(part.path, 1, 2) > -16, `트랙 ${index}: ${loudness(part.path, 1, 2)}`);
    }
  });

  await t.test('화면에서 고르고, 미리 어림하고, 나눠 받고, 묶어 받는다', async () => {
    const page = await browser.newPage({ viewport: { width: 375, height: 700 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/index.html`);
    ffmpeg('-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=5:duration=120', '-i', at('speech.mka'),
      '-c:v', 'libx264', '-c:a', 'copy', '-metadata:s:a:0', 'language=kor', at('movie.mkv'));
    await page.setInputFiles('#file', at('movie.mkv'));
    await page.click('#audioList .row-action');
    const panel = page.locator('.audio-panel');
    // 말소리용이 기본이고, 원본은 훑어 본 다음 진짜 크기가 나온다(384kbps × 120초).
    assert.ok(await panel.locator('input[value="speech"]').isChecked());
    await page.waitForFunction(() => document.querySelector('.pick-size').textContent === '5.5MB');
    assert.match(await panel.locator('.audio-summary').textContent(), /파일 하나/);

    await panel.locator('select').selectOption('own');
    await panel.locator('input[type="text"]').fill('없음');
    assert.ok(await panel.locator('button.primary').isDisabled());
    await panel.locator('input[type="text"]').fill('2');

    // 원본 그대로 셋으로. 이어 붙이면 원본과 바이트까지 같다.
    await panel.locator('input[value="original"]').check();
    assert.match(await panel.locator('.audio-summary').textContent(), /3개/);
    await panel.locator('button.primary').click();
    await page.waitForSelector('.audio-made .row:nth-child(3)');
    const names = await panel.locator('.audio-made .row-title').allTextContents();
    assert.deepEqual(names, [1, 2, 3].map((n) => `movie.ko.track2.part${n}.ac3`.replace('.ko.', names[0].includes('.kor.') ? '.kor.' : '.ko.')));
    const pieces = [];
    for (const index of [0, 1, 2]) {
      const [download] = await Promise.all([page.waitForEvent('download'),
        panel.locator('.audio-made .row-action').nth(index).click()]);
      pieces.push(readFileSync(await download.path()));
    }
    assert.ok(pieces.every((one) => one.length <= 2e6));
    ffmpeg('-i', at('movie.mkv'), '-map', '0:a', '-c', 'copy', at('whole.ac3'));
    assert.ok(Buffer.concat(pieces).equals(readFileSync(at('whole.ac3'))));

    const [zip] = await Promise.all([page.waitForEvent('download'), panel.getByText('한 번에 받기').click()]);
    writeFileSync(at('all.zip'), readFileSync(await zip.path()));
    execFileSync('python3', ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None and len(z.namelist())==3', at('all.zip')]);

    // 펼친 칸과 결과가 폰 화면을 넘치지 않는다.
    for (const width of [320, 375]) {
      await page.setViewportSize({ width, height: 700 });
      assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('body *')]
        .filter((one) => one.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
        .map((one) => one.className || one.tagName)), []);
    }

    // 변환하다 멈추면 멈추고, 다시 할 수 있다.
    await panel.locator('input[value="listen"]').check();
    await panel.locator('button.primary').click();
    await panel.getByText('멈추기').click();
    await page.waitForFunction(() => /멈췄습니다/.test(document.querySelector('.audio-summary').textContent));
    await panel.locator('input[value="small"]').check();
    const [small] = await Promise.all([page.waitForEvent('download'), panel.locator('button.primary').click()]);
    assert.match(small.suggestedFilename(), /^movie\.\w+\.track2\.32k\.ogg$/);
    assert.deepEqual(errors, []);
    await page.close();
  });

  await t.test('원본이 이미 작으면 변환을 권하지 않는다', async () => {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/index.html`);
    ffmpeg('-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=5:duration=20', '-f', 'lavfi',
      '-i', 'sine=frequency=300:sample_rate=48000:duration=20', '-c:v', 'libx264', '-c:a', 'libmp3lame', '-b:a', '56k', at('tiny.mkv'));
    await page.setInputFiles('#file', at('tiny.mkv'));
    await page.click('#audioList .row-action');
    await page.waitForFunction(() => document.querySelector('.audio-panel input[value="original"]').checked);
    assert.ok(await page.locator('.audio-panel input[value="speech"]').isDisabled());
    assert.match(await page.locator('.pick.off').first().textContent(), /이미 이보다 작습니다/);
    await page.close();
  });
});
