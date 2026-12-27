// 잘라낸 MP4 를 **바깥 도구**가 흠 없이 읽는가.
//
// MP4 자르기는 조각 표를 통째로 다시 짜는 일이다. 우리가 쓴 표를 우리 해석기로
// 다시 읽어 보는 것만으로는 '둘 다 같은 오해를 하고 있는' 경우를 못 잡는다.
// 그래서 ffmpeg 에 직접 물어본다 — 특히 **잘린 첫 프레임이 원본의 그 지점과
// 같은 그림인지**를 픽셀로 맞춰 본다. 위치 값이 한 군데만 어긋나도 깨진다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { mp4CutBlob, planMp4Cut } from '../src/mp4Cut.js';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

function has(tool) {
  const run = spawnSync(tool, ['-version'], { stdio: 'ignore' });
  return !run.error && run.status === 0;
}
const ready = has('ffmpeg') && has('ffprobe');
const skip = ready ? false : 'ffmpeg · ffprobe 가 없어 건너뜁니다';

function complaintsOf(args) {
  const run = spawnSync('ffmpeg', args, { encoding: 'utf8' });
  assert.equal(run.status, 0, `ffmpeg 이 실패했다:\n${run.stderr}`);
  return (run.stderr || '').trim();
}

const probe = (args) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', ...args, '-of', 'json'],
                                                { encoding: 'utf8' }));

async function cutTo(work, wantMs, name = 'clips.mp4') {
  const file = new File([readFileSync(fixture(name))], name);
  const plan = await planMp4Cut(file, wantMs);
  const out = join(work, 'cut.mp4');
  writeFileSync(out, Buffer.from(await mp4CutBlob(file, plan).arrayBuffer()));
  return { out, plan };
}

async function withWork(body) {
  const work = mkdtempSync(join(tmpdir(), 'mp4cut-'));
  try {
    return await body(work);            // await 를 빼면 끝나기 전에 지워 버린다
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

test('ffmpeg 이 영상·소리·자막을 끝까지 군말 없이 읽는다', { skip }, async () => {
  await withWork(async (work) => {
    const { out } = await cutTo(work, 10000);
    for (const stream of ['0:v', '0:a']) {
      const said = complaintsOf(['-v', 'warning', '-i', out, '-map', stream, '-f', 'null', '-']);
      assert.equal(said, '', `${stream} 를 읽으며 ffmpeg 이 투덜댔다:\n${said}`);
    }
    // 자막은 null 로 흘려보낼 수 없다(인코더가 없다). 글로 뽑아 보게 한다.
    const said = complaintsOf(['-v', 'warning', '-y', '-i', out, '-map', '0:s',
                               join(work, 'subs.srt')]);
    assert.equal(said, '', `자막을 뽑으며 ffmpeg 이 투덜댔다:\n${said}`);
  });
});

test('첫 프레임이 원본의 그 지점과 같은 그림이다', { skip }, async () => {
  // 가장 센 증거다. 위치 값이 한 바이트라도 어긋나면 그림이 달라진다.
  await withWork(async (work) => {
    const { out, plan } = await cutTo(work, 10000);
    const shot = (args, name) => {
      execFileSync('ffmpeg', ['-v', 'error', '-y', ...args, '-frames:v', '1', join(work, name)]);
      return createHash('sha256').update(readFileSync(join(work, name))).digest('hex');
    };
    const ours = shot(['-i', out], 'a.png');
    const original = shot(['-ss', String(plan.cutMs / 1000), '-i', fixture('clips.mp4')], 'b.png');
    assert.equal(ours, original, '잘라낸 첫 프레임이 원본의 그 지점과 다릅니다');
  });
});

test('첫 프레임이 키프레임이다', { skip }, async () => {
  await withWork(async (work) => {
    const { out } = await cutTo(work, 10000);
    const frames = probe(['-select_streams', 'v', '-show_entries', 'frame=key_frame',
                          '-read_intervals', '%+0.2', out]).frames;
    assert.equal(frames[0].key_frame, 1, '첫 프레임이 키프레임이 아니라 그림이 깨집니다');
  });
});

test('모든 트랙이 0 초에서 함께 시작한다', { skip }, async () => {
  // 하나라도 늦게 시작하면 입이 안 맞는다.
  await withWork(async (work) => {
    const { out } = await cutTo(work, 10000);
    const streams = probe(['-show_entries', 'stream=codec_type,start_time', out]).streams;
    assert.equal(streams.length, 3);
    for (const stream of streams) {
      assert.ok(Math.abs(Number(stream.start_time)) < 0.05,
                `${stream.codec_type} 가 ${stream.start_time} 초에 시작합니다`);
    }
  });
});

test('길이가 잘라낸 만큼 줄어든다', { skip }, async () => {
  await withWork(async (work) => {
    const before = Number(probe(['-show_entries', 'format=duration', fixture('clips.mp4')])
      .format.duration);
    const { out, plan } = await cutTo(work, 10000);
    const after = Number(probe(['-show_entries', 'format=duration', out]).format.duration);
    // 조각 하나(수십 밀리초)만큼은 어긋날 수 있다.
    assert.ok(Math.abs((before - plan.cutMs / 1000) - after) < 0.1,
              `길이가 맞지 않습니다: ${before} - ${plan.cutMs / 1000} ≠ ${after}`);
  });
});

test('가운데를 찾아가도(탐색) 멀쩡하다', { skip }, async () => {
  await withWork(async (work) => {
    const { out } = await cutTo(work, 10000);
    const said = complaintsOf(['-v', 'warning', '-ss', '8', '-i', out,
                              '-map', '0:v', '-frames:v', '1', '-f', 'null', '-']);
    assert.equal(said, '', `탐색하며 ffmpeg 이 투덜댔다:\n${said}`);
  });
});

test('ffmpeg 이 다시 담아도(remux) 군말이 없다', { skip }, async () => {
  // 표가 조금만 어긋나도 다시 담을 때 드러난다.
  await withWork(async (work) => {
    const { out } = await cutTo(work, 10000);
    // MKV 로는 못 옮긴다(ffmpeg 이 mov_text 를 마트로스카에 못 넣는다). MP4 로 옮긴다.
    const said = complaintsOf(['-v', 'warning', '-y', '-i', out, '-c', 'copy',
                               join(work, 'again.mp4')]);
    assert.equal(said, '', `다시 담으며 ffmpeg 이 투덜댔다:\n${said}`);
  });
});

test('moov 가 앞에 오는 파일(faststart)도 똑같이 된다', { skip }, async () => {
  await withWork(async (work) => {
    const fast = join(work, 'fast.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', fixture('clips.mp4'),
                            '-c', 'copy', '-movflags', '+faststart', fast]);
    const file = new File([readFileSync(fast)], 'fast.mp4');
    const plan = await planMp4Cut(file, 10000);
    const out = join(work, 'fastcut.mp4');
    writeFileSync(out, Buffer.from(await mp4CutBlob(file, plan).arrayBuffer()));
    const said = complaintsOf(['-v', 'warning', '-i', out, '-f', 'null', '-']);
    assert.equal(said, '', `faststart 파일에서 ffmpeg 이 투덜댔다:\n${said}`);
  });
});

test('키프레임이 아닌 자리에서도 그 시각의 그림이 나온다', { skip }, async () => {
  // 이것이 '초 아래까지 정확하다' 의 증거다. 12.345초는 키프레임이 아니다
  // (키프레임은 1초 간격). 앞 키프레임 12.0초까지 되감아 두고 0.345초를 숨긴다.
  await withWork(async (work) => {
    const { out, plan } = await cutTo(work, 12345);
    assert.equal(plan.cutMs, 12345);
    assert.equal(plan.keyframeMs, 12000, '앞 키프레임을 잘못 골랐습니다');

    const shot = (args, name) => {
      execFileSync('ffmpeg', ['-v', 'error', '-y', ...args, '-frames:v', '1', join(work, name)]);
      return createHash('sha256').update(readFileSync(join(work, name))).digest('hex');
    };
    const ours = shot(['-i', out], 'a.png');
    const wanted = shot(['-ss', '12.345', '-i', fixture('clips.mp4')], 'b.png');
    const keyframe = shot(['-ss', '12.0', '-i', fixture('clips.mp4')], 'c.png');

    assert.equal(ours, wanted, '요청한 시각의 그림이 아닙니다');
    assert.notEqual(ours, keyframe, '키프레임 그림이 나왔습니다 — 숨기기가 안 먹었습니다');
  });
});

test('ffmpeg 이 같은 자리를 자른 것과 길이가 같다', { skip }, async () => {
  // ffmpeg 의 `-ss … -c copy` 도 편집 목록으로 같은 일을 한다. 소수점까지 맞으면
  // 우리가 같은 규칙을 쓰고 있다는 뜻이다.
  await withWork(async (work) => {
    const { out } = await cutTo(work, 12345);
    const theirs = join(work, 'ff.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '12.345', '-i', fixture('clips.mp4'),
                            '-c', 'copy', '-map', '0:v', '-map', '0:a', theirs]);
    const ms = (path) => Number(probe(['-show_entries', 'format=duration', path]).format.duration);
    assert.ok(Math.abs(ms(out) - ms(theirs)) < 0.002,
              `길이가 다릅니다: 우리 ${ms(out)} vs ffmpeg ${ms(theirs)}`);
  });
});

test('자막은 편집 목록을 무시하는 읽개에서도 맞는다', { skip }, async () => {
  // 자막은 조각이 드문드문해서 편집 목록을 걸면 ffmpeg 이 조각 경계로 올려
  // 버린다(실측: 2.655초 어긋남). 그래서 조각 길이로 맞춘다 — 양쪽 다 맞아야 한다.
  await withWork(async (work) => {
    const { out } = await cutTo(work, 12345);
    const times = (extra) => probe([...extra, '-select_streams', 's',
                                    '-show_entries', 'packet=pts_time', out])
      .packets.map((packet) => Number(packet.pts_time));
    const honoured = times([]);
    const ignored = times(['-ignore_editlist', '1']);
    // 편집 목록을 보면 끝이 길이에 걸려 잘릴 수 있다(맞는 동작). 시각 자체는
    // 하나도 달라지면 안 된다.
    assert.deepEqual(honoured, ignored.slice(0, honoured.length),
                     '편집 목록을 보느냐에 따라 자막 시각이 달라집니다');
    // 원본 15초 자막은 15 − 12.345 = 2.655 초에 떠야 한다.
    assert.ok(honoured.some((time) => Math.abs(time - 2.655) < 0.01),
              `자막이 2.655초에 없습니다: ${honoured}`);
  });
});
