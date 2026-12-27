// 꺼낸 소리를 **바깥 도구**가 어떻게 보는가.
//
// 우리 쪽 시험만으로는 '내가 지은 머리말을 내가 읽어 맞다고 하는' 돌림이 된다.
// 그래서 같은 트랙을 ffmpeg 에게도 꺼내게 하고 둘을 맞춰 본다.
//
// **재어 본 결과를 먼저 적어 둔다.** AAC · AC-3 · FLAC 은 MKV 든 MP4 든
// ffmpeg 이 꺼낸 것과 **바이트까지 같다.** MP3 는 ffmpeg 이 맨 앞에 Xing 머리말
// 한 조각을 새로 지어 붙이고, **그 뒤는 우리 것과 바이트까지 같다.**

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readStructure } from '../src/structure.js';
import { audioBlob, planAudio } from '../src/audio.js';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

function has(tool) {
  const run = spawnSync(tool, ['-version'], { stdio: 'ignore' });
  return !run.error && run.status === 0;
}
const ready = has('ffmpeg') && has('ffprobe');
const skipReason = 'ffmpeg 이 없어 건너뜁니다';

function ffmpeg(args) {
  const run = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { encoding: 'utf8' });
  assert.equal(run.status, 0, `ffmpeg 이 실패했다:\n${run.stderr}`);
}

async function extract(name, codecId, work) {
  const path0 = name.startsWith('/') ? name : fixture(name);
  const file = new File([readFileSync(path0)], name);
  const structure = await readStructure(file);
  const track = structure.tracks.find((entry) => entry.codecId === codecId);
  assert.ok(track, `${name} 에 ${codecId} 트랙이 없습니다`);
  const plan = await planAudio(file, structure, track.id);
  const path = join(work, `mine.${plan.ext}`);
  writeFileSync(path, Buffer.from(await (await audioBlob(file, plan)).arrayBuffer()));
  return { path, plan, index: structure.tracks.filter((e) => e.kind === 'audio').indexOf(track) };
}

test('MKV 에서 꺼낸 소리가 ffmpeg 이 꺼낸 것과 바이트까지 같다', { timeout: 120000 }, async (t) => {
  if (!ready) return t.skip(skipReason);
  const work = mkdtempSync(join(tmpdir(), 'audio-'));
  try {
    for (const [codecId, ext] of [['A_AAC', 'aac'], ['A_AC3', 'ac3'], ['A_FLAC', 'flac']]) {
      const mine = await extract('sound.mkv', codecId, work);
      const theirs = join(work, `theirs.${ext}`);
      ffmpeg(['-i', fixture('sound.mkv'), '-map', `0:a:${mine.index}`, '-c', 'copy', theirs]);
      assert.deepEqual(
        readFileSync(mine.path),
        readFileSync(theirs),
        `${codecId} 를 꺼낸 결과가 ffmpeg 과 다릅니다`,
      );
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('MP4 의 표를 풀어 꺼낸 소리도 ffmpeg 과 바이트까지 같다', { timeout: 120000 }, async (t) => {
  if (!ready) return t.skip(skipReason);
  const work = mkdtempSync(join(tmpdir(), 'audio-'));
  try {
    for (const [codecId, ext] of [['mp4a', 'aac'], ['ac-3', 'ac3']]) {
      const mine = await extract('sound.mp4', codecId, work);
      const theirs = join(work, `theirs.${ext}`);
      ffmpeg(['-i', fixture('sound.mp4'), '-map', `0:a:${mine.index}`, '-c', 'copy', theirs]);
      assert.deepEqual(
        readFileSync(mine.path),
        readFileSync(theirs),
        `${codecId} 를 MP4 에서 꺼낸 결과가 ffmpeg 과 다릅니다`,
      );
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

/**
 * MP3 는 겹쌓기(lacing)가 걸린 트랙이기도 하다.
 *
 * mkvmerge 가 MP3 를 고정 겹쌓기로 묶으므로, 이 시험이 통과한다는 것은 겹쌓기를
 * 제대로 풀었다는 뜻이기도 하다. 한 조각이라도 자리를 잘못 잡으면 그 뒤가 전부
 * 밀려 소리가 달라진다.
 */
test('겹쌓인 MP3 를 풀어 꺼낸 것이, 새로 붙은 머리말을 빼면 ffmpeg 과 같다', { timeout: 120000 }, async (t) => {
  if (!ready) return t.skip(skipReason);
  const work = mkdtempSync(join(tmpdir(), 'audio-'));
  try {
    const mine = await extract('sound.mkv', 'A_MPEG/L3', work);
    const theirs = join(work, 'theirs.mp3');
    ffmpeg(['-i', fixture('sound.mkv'), '-map', `0:a:${mine.index}`, '-c', 'copy', theirs]);

    const ours = readFileSync(mine.path);
    const full = readFileSync(theirs);
    const extra = full.length - ours.length;
    assert.ok(extra > 0, 'ffmpeg 이 붙이는 머리말 조각이 있어야 합니다');
    assert.ok(full.subarray(0, extra).includes('Xing') || full.subarray(0, extra).includes('Info'));
    assert.deepEqual(full.subarray(extra), ours);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('꺼낸 소리를 ffprobe 가 군말 없이 읽는다', { timeout: 120000 }, async (t) => {
  if (!ready) return t.skip(skipReason);
  const work = mkdtempSync(join(tmpdir(), 'audio-'));
  try {
    const expected = { A_AAC: 'aac', A_AC3: 'ac3', 'A_MPEG/L3': 'mp3', A_FLAC: 'flac' };
    for (const [codecId, codecName] of Object.entries(expected)) {
      const mine = await extract('sound.mkv', codecId, work);
      const run = spawnSync('ffprobe', [
        '-v', 'error', '-show_entries', 'stream=codec_name,channels,sample_rate',
        '-of', 'csv=p=0', mine.path,
      ], { encoding: 'utf8' });
      assert.equal(run.status, 0, `ffprobe 가 ${codecId} 를 읽지 못했다:\n${run.stderr}`);
      assert.equal(run.stderr.trim(), '', `ffprobe 가 ${codecId} 에 군말을 했다: ${run.stderr}`);
      assert.equal(run.stdout.trim(), `${codecName},48000,2`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

/**
 * 옛 mkvmerge 는 AC-3·MP3·DTS 의 늘 똑같은 앞머리를 떼어 두고 담았다(머리말 떼기
 * 압축). 도로 붙이지 않으면 재생기가 못 여는 파일이 나온다. 요즘 mkvmerge 는 이
 * 꼴을 안 만들어, 있는 파일에서 앞머리 두 바이트를 떼어 직접 짓는다.
 */
test('머리말을 떼어 담은 트랙도 도로 붙여 꺼낸다', async () => {
  const file = new File([readFileSync(fixture('sound.mkv'))], 'x.mkv');
  const structure = await readStructure(file);
  const track = structure.tracks.find((entry) => entry.codecId === 'A_AC3');
  const whole = await planAudio(file, structure, track.id);
  const want = new Uint8Array(await (await audioBlob(file, whole)).arrayBuffer());

  const stripped = {
    ...whole,
    prefix: new Uint8Array([0x0b, 0x77]),
    spans: whole.spans.map((span) => ({ offset: span.offset + 2, size: span.size - 2 })),
  };
  const got = new Uint8Array(await (await audioBlob(file, stripped)).arrayBuffer());
  assert.deepEqual(got, want);
});

test('MP3 가 든 MP4 와, 상자를 한 겹 더 싼 MOV 도 꺼낸다', { timeout: 120000 }, async (t) => {
  if (!ready) return t.skip(skipReason);
  const work = mkdtempSync(join(tmpdir(), 'audio-'));
  try {
    const mp3 = join(work, 'mp3.mp4');
    ffmpeg(['-i', fixture('sound.mkv'), '-map', '0:a:2', '-c', 'copy', mp3]);
    const a = await extract(mp3, 'mp4a', work);
    assert.equal(a.plan.ext, 'mp3');
    const fromMkv = await extract('sound.mkv', 'A_MPEG/L3', work);
    assert.equal(a.plan.bytes, fromMkv.plan.bytes);

    const mov = join(work, 'aac.mov');
    ffmpeg(['-i', fixture('sound.mp4'), '-map', '0:a:0', '-c', 'copy', mov]);
    const b = await extract(mov, 'mp4a', work);
    const theirs = join(work, 'theirs.aac');
    ffmpeg(['-i', mov, '-c', 'copy', theirs]);
    assert.deepEqual(readFileSync(b.path), readFileSync(theirs));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
