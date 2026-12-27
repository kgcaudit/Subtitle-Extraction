// 고친 영상을 **바깥 도구**가 흠 없이 읽는가 — ffmpeg · mkvmerge 에게 묻는다.
//
// 가장 매서운 물음은 '남은 그림이 원본의 그 그림과 같은가' 다. 그래서 고친 파일과
// 원본을 각각 풀어 **한 장 한 장의 지문(framemd5)** 을 견준다. 자리 값이 한 군데만
// 어긋나도 그림이 깨지거나 엉뚱한 장이 나온다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readStructure } from '../src/structure.js';
import { fixedBlob, planFixes, writeFixed } from '../src/fix.js';

const env = { ...process.env, LC_ALL: 'C.UTF-8' };
function run(tool, args) {
  const done = spawnSync(tool, args, { encoding: 'utf8', env, maxBuffer: 64 << 20 });
  assert.equal(done.status, 0, `${tool} ${args.join(' ')}\n${done.stderr}${done.stdout.slice(0, 500)}`);
  return done;
}
const has = (tool, flag) => { const r = spawnSync(tool, [flag], { stdio: 'ignore' }); return !r.error && r.status === 0; };
const ready = has('ffmpeg', '-version') && has('ffprobe', '-version') && has('mkvmerge', '--version');

const CHAPTERS = `;FFMETADATA1
[CHAPTER]
TIMEBASE=1/1000
START=0
END=5000
title=첫째
[CHAPTER]
TIMEBASE=1/1000
START=5000
END=12000
title=둘째
[CHAPTER]
TIMEBASE=1/1000
START=12000
END=20000
title=셋째
`;
const SUBS = '1\n00:00:01,000 --> 00:00:03,000\n하나\n\n2\n00:00:09,000 --> 00:00:14,000\n둘\n\n3\n00:00:15,000 --> 00:00:18,000\n셋\n';

/** B 프레임이 든 20초짜리. 소리 둘, 자막 하나, 챕터 셋. */
let work = null;
function sources() {
  if (work) return work;
  work = mkdtempSync(join(tmpdir(), 'fix-'));
  process.on('exit', () => rmSync(work, { recursive: true, force: true }));
  const at = (name) => join(work, name);
  writeFileSync(at('ch.txt'), CHAPTERS);
  writeFileSync(at('s.srt'), SUBS);
  const inputs = ['-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=25:d=20', '-f', 'lavfi', '-i', 'sine=440:d=20',
    '-f', 'lavfi', '-i', 'sine=880:d=20', '-i', at('s.srt'), '-i', at('ch.txt'),
    '-map', '0', '-map', '1', '-map', '2', '-map', '3', '-map_metadata', '4',
    '-c:v', 'libx264', '-g', '25', '-bf', '3', '-c:a', 'aac'];
  const ff = (args) => run('ffmpeg', ['-v', 'error', '-y', ...args]);
  ff([...inputs, '-c:s', 'srt', '-cluster_time_limit', '2000', at('ffmpeg.mkv')]);
  ff([...inputs, '-c:s', 'mov_text', at('back.mp4')]);
  ff(['-i', at('back.mp4'), '-map', '0:v', '-map', '0:a', '-map', '0:s', '-c', 'copy', '-movflags', '+faststart', at('front.mp4')]);
  ff(['-i', at('back.mp4'), '-itsoffset', '1.5', '-i', at('back.mp4'), '-map', '0:v', '-map', '1:a:0', '-c', 'copy', at('delay.mp4')]);
  run('mkvmerge', ['-q', '-o', at('mkvmerge.mkv'), '--cluster-length', '2000ms', at('ffmpeg.mkv')]);
  return work;
}
const src = (name) => join(sources(), name);

async function fix(name, changes) {
  const file = new File([readFileSync(src(name))], name);
  const container = name.endsWith('mp4') ? 'mp4' : 'mkv';
  const plan = await planFixes(file, container, changes);
  const bytes = Buffer.from(await (await fixedBlob(plan)).arrayBuffer());
  assert.equal(bytes.length, plan.newSize, '계획한 크기와 실제가 같아야 한다');

  // 폴더에 바로 쓰는 길도 바이트까지 같아야 한다.
  const written = [];
  await writeFixed(plan, { write: async (c) => { written.push(Buffer.from(c instanceof Blob ? await c.arrayBuffer() : c)); } });
  assert.ok(Buffer.concat(written).equals(bytes), '두 가지 저장 길의 결과가 다르다');

  const out = src(`out-${Math.random().toString(36).slice(2)}.${container}`);
  writeFileSync(out, bytes);
  const quiet = run('ffmpeg', ['-v', 'warning', '-i', out, '-map', '0:v?', '-map', '0:a?', '-map', '0:s?', '-c:s', 'copy', '-f', 'null', '-']);
  assert.equal(quiet.stderr.trim(), '', `ffmpeg 이 군말을 했다:\n${quiet.stderr}`);
  if (container === 'mkv') {
    const seen = JSON.parse(run('mkvmerge', ['-J', out]).stdout);
    assert.deepEqual(seen.warnings, []);
    assert.deepEqual(seen.errors, []);
  }
  return { out, plan, structure: await readStructure(new File([bytes], name)) };
}

/** 화면에 나오는 그림마다의 지문. */
function frames(path, before = []) {
  const text = run('ffmpeg', ['-v', 'error', ...before, '-i', path, '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'framemd5', '-']).stdout;
  return text.split('\n').filter((line) => line && line[0] !== '#').map((line) => line.split(',').pop().trim());
}
const probe = (path, args) => JSON.parse(run('ffprobe', ['-v', 'error', '-of', 'json', ...args, path]).stdout);
const chaptersOf = (path) => probe(path, ['-show_chapters']).chapters
  .map((one) => [Math.round(one.start_time * 1000), one.tags.title]);
const near = (a, b, slack, what) => assert.ok(Math.abs(a - b) <= slack, `${what}: ${a} ≠ ${b}`);

const it = (name, body) => test(name, { timeout: 180000 }, async (t) => (ready ? body(t) : t.skip('바깥 도구가 없습니다')));

for (const name of ['ffmpeg.mkv', 'mkvmerge.mkv', 'back.mp4', 'front.mp4']) {
  it(`뒤 자르기: 남은 그림이 원본과 한 장 한 장 같다 — ${name}`, async () => {
    const whole = frames(src(name));
    const { out } = await fix(name, { untilMs: 10_480 });
    const left = frames(out);
    // 10.48초 = 262장. B 프레임이 기대는 뒷그림이 MKV 에서는 한두 장 딸려 올 수 있다.
    assert.ok(left.length >= 262 && left.length <= 265, `남은 장 수가 이상하다: ${left.length}`);
    assert.deepEqual(left.slice(0, 262), whole.slice(0, 262));

    const { format, streams } = probe(out, ['-show_format', '-show_streams']);
    near(Number(format.duration), 10.48, 0.13, '길이');
    assert.equal(streams.filter((one) => one.codec_type === 'audio').length, 2);

    if (name !== 'front.mp4') {
      assert.deepEqual(chaptersOf(out), [[0, '첫째'], [5000, '둘째']]);
    }
    // 9~14초 자막은 끝에 맞춰 줄고, 15초 자막은 사라진다.
    const cues = run('ffmpeg', ['-v', 'error', '-i', out, '-map', '0:s:0', '-f', 'srt', '-']).stdout;
    // (원본 MKV 는 AAC 앞머리 때문에 모든 시각이 23밀리초 뒤에서 시작한다)
    assert.match(cues, /00:00:09,0[02]\d --> 00:00:10,(4[78]|50)\d/);
    assert.doesNotMatch(cues, /셋/);
  });

  it(`앞뒤를 함께 자르고 소리 하나를 뺀다 — ${name}`, async () => {
    const file = new File([readFileSync(src(name))], name);
    const before = await readStructure(file);
    const audio = before.tracks.filter((one) => one.kind === 'audio');
    const { out, plan, structure } = await fix(name, { fromMs: 4000, untilMs: 12_000, drop: [audio[0].id] });
    assert.equal(structure.tracks.filter((one) => one.kind === 'audio').length, 1);

    const whole = frames(src(name));
    const left = frames(out);
    const first = whole.indexOf(left[0]);
    near(first / 25, plan.cutMs / 1000, 0.09, '첫 그림의 자리');
    const count = 300 - first;
    assert.deepEqual(left.slice(0, count), whole.slice(first, 300));

    // 남긴 것이 정말 둘째 소리(880Hz)인가. 440Hz 는 1초에 영점을 880번 지난다.
    const pcm = spawnSync('ffmpeg', ['-v', 'error', '-ss', '2', '-t', '1', '-i', out, '-map', '0:a:0', '-ac', '1', '-ar', '44100', '-f', 's16le', '-'], { maxBuffer: 1 << 24 }).stdout;
    let crossings = 0;
    for (let i = 2; i + 1 < pcm.length; i += 2) if ((pcm.readInt16LE(i - 2) < 0) !== (pcm.readInt16LE(i) < 0)) crossings += 1;
    near(crossings, 1760, 30, '남은 소리의 높이');
  });
}

for (const name of ['ffmpeg.mkv', 'mkvmerge.mkv']) {
  it(`제목·이름·언어·표시·챕터를 고친다 — ${name}`, async () => {
    // 빈 자리에 다 못 들어갈 만큼 길게 적어 뒤가 밀리게 한다.
    const long = '아주 긴 이름 '.repeat(500);
    const { out, structure } = await fix(name, {
      title: '새 제목',
      tracks: new Map([
        [2, { name: long, language: 'ko', default: false }],
        [3, { name: '', language: 'en', default: true }],
        [4, { name: '강제 자막', forced: true, language: 'zh-Hant' }],
      ]),
      chapters: [{ startMs: 0, title: '열기' }, { startMs: 7500, title: '새로 넣은 장' }],
    });
    const seen = JSON.parse(run('mkvmerge', ['-J', out]).stdout);
    assert.equal(seen.container.properties.title, '새 제목');
    assert.equal(probe(out, ['-show_format']).format.tags.title, '새 제목');
    const [, a, b, s] = seen.tracks.map((one) => one.properties);
    assert.equal(a.track_name, long);
    assert.deepEqual([a.language, a.language_ietf, a.default_track], ['kor', 'ko', false]);
    assert.deepEqual([b.track_name, b.language, b.default_track], [undefined, 'eng', true]);
    assert.deepEqual([s.track_name, s.language, s.language_ietf, s.forced_track], ['강제 자막', 'chi', 'zh-Hant', true]);
    assert.deepEqual(chaptersOf(out), [[0, '열기'], [7500, '새로 넣은 장']]);
    assert.deepEqual(structure.chapters.map((one) => one.title), ['열기', '새로 넣은 장']);

    // 뒤가 밀렸어도 그림은 그대로고, 색인으로 건너뛰어도 제자리에 떨어진다.
    assert.deepEqual(frames(out), frames(src(name)));
    assert.deepEqual(frames(out, ['-ss', '15']), frames(src(name), ['-ss', '15']));
  });

  it(`챕터를 다 지우고, 없는 파일에 새로 넣는다 — ${name}`, async () => {
    const { out } = await fix(name, { chapters: [] });
    assert.deepEqual(chaptersOf(out), []);
    const bare = src(`bare-${name}`);
    run('mkvmerge', ['-q', '-o', bare, '--no-chapters', src(name)]);
    const added = await fix(`bare-${name}`, { chapters: [{ startMs: 3000, title: '처음 넣은 장' }] });
    assert.deepEqual(chaptersOf(added.out), [[3000, '처음 넣은 장']]);
    assert.deepEqual(frames(added.out, ['-ss', '15']), frames(src(name), ['-ss', '15']));
  });
}

it('소리가 늦게 시작하는 MP4 는 잘라도 그 어긋남이 지켜진다', async () => {
  const starts = (path) => probe(path, ['-show_streams']).streams
    .find((one) => one.codec_type === 'audio');
  const was = starts(src('delay.mp4'));
  const end = Number(was.start_time) + Number(was.duration);

  const front = starts((await fix('delay.mp4', { fromMs: 8000 })).out);
  near(Number(front.start_time) + Number(front.duration), end - 8, 0.03, '앞을 자른 뒤 소리가 끝나는 자리');
  // 소리가 시작하기도 전에서 자르면 남은 지연이 그대로 있어야 한다.
  const early = starts((await fix('delay.mp4', { fromMs: 1000 })).out);
  near(Number(early.start_time), Number(was.start_time) - 1, 0.03, '남은 지연');
  const tail = starts((await fix('delay.mp4', { untilMs: 10_000 })).out);
  near(Number(tail.start_time), Number(was.start_time), 0.03, '뒤를 자른 뒤 소리가 시작하는 자리');
});

it('영상보다 뒤나, 앞뒤가 뒤집힌 구간은 거절한다', async () => {
  for (const name of ['mkvmerge.mkv', 'back.mp4']) {
    await assert.rejects(fix(name, { untilMs: 60_000 }), /영상 길이보다 뒤/);
    await assert.rejects(fix(name, { fromMs: 9000, untilMs: 5000 }), /뒤입니다/);
  }
});
