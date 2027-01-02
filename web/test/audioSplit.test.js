import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { audioBlob, planAudio } from '../src/audio.js';
import { BlobSink, centerComesFirst, convertSupport } from '../src/audioConvert.js';
import { Mixer, mixMatrix } from '../src/audioMix.js';
import {
  PartPacer, byteRate, encodingFor, estimate, fitBitrate, partLabel, quietest, splitPlan, usableBytes,
} from '../src/audioSplit.js';
import { readStructure } from '../src/structure.js';

const HOURS2 = 7200;

test('두 시간짜리를 30MB 로 나누면 몇 개인지 미리 안다', () => {
  const usable = usableBytes(30);
  const film = { channels: 6, sampleRate: 48000 };
  assert.ok(usable < 30e6);
  assert.equal(estimate(encodingFor('listen', film), HOURS2, usable).parts, 4);
  assert.equal(estimate(encodingFor('speech', film), HOURS2, usable).parts, 2);
  // 그대로면 5·3·2개다. 한 끗 차이일 때는 비트율을 조금 낮춰 하나씩 줄인다.
  assert.equal(estimate(encodingFor('small', film), HOURS2, usable).parts, 1);
});

test('비트율은 1할까지만 낮춘다', () => {
  const encoding = { codec: 'opus', bitrate: 32000 };
  const usable = usableBytes(30);
  const fitted = fitBitrate(encoding, HOURS2, usable);
  assert.ok(fitted.bitrate < 32000 && fitted.bitrate >= 28800);
  assert.ok(byteRate(fitted) * HOURS2 <= usable);
  assert.equal(fitBitrate(encoding, HOURS2 * 1.4, usable).bitrate, 32000, '많이 낮춰야 하면 안 건드린다');
  assert.equal(fitBitrate(encoding, HOURS2, Infinity).bitrate, 32000);
});

test('원본보다 많은 채널·높은 표본율로 부풀리지 않는다', () => {
  assert.deepEqual(encodingFor('listen', { channels: 1, sampleRate: 44100 }),
    { codec: 'aac', channels: 1, sampleRate: 44100, bitrate: 64000, ext: 'm4a' });
  assert.equal(encodingFor('speech', { channels: 2, sampleRate: 96000 }).sampleRate, 48000);
  assert.ok(encodingFor('speech', { channels: 1, sampleRate: 8000 }).bitrate < 24000);
  assert.equal(encodingFor('small', { channels: 2, sampleRate: 44100 }).sampleRate, 48000);
});

test('압축기가 시킨 것보다 더 써도 정한 크기를 안 넘는다', () => {
  for (const extra of [0.6, 1, 1.25]) {
    const usable = 1e6;
    const duration = 1000;
    const nominal = 4000;
    const pacer = new PartPacer({ usable, rate: nominal, duration });
    const sizes = [];
    let done = 0;
    let elapsed = 0;
    while (done + elapsed < duration) {
      const bytes = elapsed * nominal * extra;
      pacer.observe(bytes, elapsed);
      if (pacer.shouldCut(elapsed, bytes)) {
        elapsed += Math.min(pacer.window, duration - done - elapsed);   // 창 끝에서 끊기는 가장 나쁜 경우
        sizes.push(elapsed * nominal * extra);
        done += elapsed;
        elapsed = 0;
        pacer.begin(done);
      } else elapsed += 0.5;
    }
    if (elapsed) sizes.push(elapsed * nominal * extra);
    assert.ok(Math.max(...sizes) <= usable, `${extra}배: ${Math.max(...sizes)}`);
    assert.ok(sizes.length <= Math.ceil((duration * nominal * extra) / usable) + 1, `${extra}배: ${sizes.length}개`);
  }
});

test('가장 조용한 곳을, 여럿이면 제자리에 가까운 쪽을 고른다', () => {
  const rate = 1000;
  const line = new Float32Array(10 * rate).fill(0.5);
  line.fill(0, 2000, 2500);
  line.fill(0, 7000, 7500);
  assert.ok(Math.abs(quietest([line], rate, 6000) - 7150) < 60);
  assert.ok(Math.abs(quietest([line], rate, 3000) - 2350) < 60);
  // 다 똑같으면 제자리에서 끊는다.
  assert.ok(Math.abs(quietest([new Float32Array(10 * rate)], rate, 5000) - 5000) < 20);
});

test('가운데 채널은 양쪽에 똑같이, 저음 전용은 빼고 섞는다', () => {
  const [left, right] = mixMatrix(6, 2);
  assert.equal(left[2], right[2]);
  assert.equal(left[3], 0);
  assert.equal(left[1], 0);
  // 가운데가 맨 앞에 오는 브라우저(AAC 차례)라면 자리도 따라 바뀐다.
  const [first] = mixMatrix(6, 2, { centerFirst: true });
  assert.equal(first[0], left[2]);
  assert.equal(first[1], 1);
  assert.equal(first[5], 0);
  assert.equal(centerComesFirst([9, 0, 0, 0, 0, 0]), true);
  assert.equal(centerComesFirst([0, 0, 9, 0, 0, 0]), false);
  assert.equal(centerComesFirst([0, 0, 0, 0, 0, 0]), false);
});

test('섞다가 넘치면 그 순간만 줄이고, 길이는 그대로다', () => {
  const mixer = new Mixer(2, 1, 8000);
  const loud = new Float32Array(1000).fill(0.3);
  loud.fill(1.5, 500, 520);
  const out = [];
  for (let at = 0; at < 1000; at += 130) {
    out.push(...mixer.push([loud.slice(at, at + 130), loud.slice(at, at + 130)])[0]);
  }
  out.push(...mixer.flush()[0]);
  assert.equal(out.length, 1000);
  assert.ok(Math.max(...out) <= 0.9801, `넘쳤다: ${Math.max(...out)}`);
  // 앞의 조용한 데는 한 톨도 안 변한다.
  assert.ok(out.slice(0, 400).every((value) => Math.abs(value - 0.3) < 1e-6));
});

test('앞쪽을 고쳐 쓰는 그릇도 받아 적는다', async () => {
  const sink = new BlobSink();
  sink.write(new Uint8Array([1, 2, 3, 4]), 0);
  sink.write(new Uint8Array([5, 6]), 4);
  sink.write(new Uint8Array([9, 9]), 1);
  sink.write(new Uint8Array([7, 8]), 5);                    // 반은 고쳐 쓰고 반은 잇는다
  assert.deepEqual([...new Uint8Array(await sink.blob('').arrayBuffer())], [1, 9, 9, 4, 5, 7, 8]);
  assert.throws(() => sink.write(new Uint8Array(1), 99));
});

test('못 바꾸는 소리는 누르기 전에 까닭을 안다', () => {
  const track = (codecId) => ({ kind: 'audio', codecId });
  assert.match(convertSupport(track('A_TRUEHD')).why, /TrueHD/);
  assert.equal(convertSupport(track('A_AC3')).ok, true);
  assert.equal(convertSupport(track('dtsc')).ok, true);
  // node 에는 AudioDecoder 가 없다 — iOS 26 보다 낮은 아이폰과 같은 처지다.
  assert.match(convertSupport(track('A_AAC')).why, /iOS 26/);
});

test('이름순으로 늘어놓아도 차례가 맞는다', () => {
  assert.equal(partLabel(0, 3), 'part1');
  assert.equal(partLabel(1, 12), 'part02');
});

/* ───────────── 원본 그대로 나누기 — 진짜 파일로 ───────────── */

const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

test('원본 그대로 나눈 것은 저마다 열리고, 이으면 처음과 같다', { skip: !hasFfmpeg && 'ffmpeg 없음', timeout: 120000 }, async () => {
  const work = mkdtempSync(join(tmpdir(), 'split-'));
  const at = (name) => join(work, name);
  const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 28 });
  const pcm = (path) => execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-f', 's16le', '-'], { maxBuffer: 1 << 28 });
  try {
    for (const [codec, flags] of [['aac', []], ['ac3', []], ['flac', []], ['pcm_s16le', []], ['libmp3lame', []], ['truehd', ['-strict', '-2']]]) {
      const source = at(`${codec}.mkv`);
      ffmpeg('-f', 'lavfi', '-i', 'anoisesrc=d=20:c=pink:r=48000:a=0.3', '-ac', '2', '-c:a', codec, ...flags, source);
      const file = new File([readFileSync(source)], 'x.mkv');
      const structure = await readStructure(file);
      const plan = await planAudio(file, structure, structure.tracks[0].id);
      const usable = Math.ceil(plan.bytes / 2.5);
      const parts = await splitPlan(file, plan, usable);
      assert.ok(parts.length >= 3, `${codec}: ${parts.length}개`);

      const bodies = [];
      const sounds = [];
      for (const [index, part] of parts.entries()) {
        const bytes = Buffer.from(await (await audioBlob(file, part)).arrayBuffer());
        assert.equal(bytes.length, part.bytes, `${codec}: 미리 센 크기와 다르다`);
        assert.ok(bytes.length <= usable, `${codec}: 넘쳤다`);
        bodies.push(bytes.subarray(part.lead?.length ?? 0));
        const path = at(`${codec}.${index}.${plan.ext}`);
        writeFileSync(path, bytes);
        sounds.push(pcm(path));                             // 오류가 나면 여기서 던진다
      }
      const whole = Buffer.from(await (await audioBlob(file, plan)).arrayBuffer());
      assert.ok(Buffer.concat(bodies).equals(whole.subarray(plan.lead?.length ?? 0)), `${codec}: 빠진 데가 있다`);
      // 잃지 않는 코덱은 풀어 놓은 소리까지 같아야 한다 — 나눈 자리에서 한 톨도 안 샌다.
      if (codec === 'flac' || codec === 'pcm_s16le') {
        assert.ok(Buffer.concat(sounds).equals(pcm(source)), `${codec}: 풀어 보니 다르다`);
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
