// 소리를 정한 크기 안으로 나누는 셈. 브라우저 기능을 쓰지 않아 그대로 시험할 수 있다.
//
// 나누는 길은 둘이다.
//
//   1. **원본 그대로 나누기** — 조각(프레임) 경계에서 끊는다. 다시 압축하지 않으니
//      한 바이트도 안 변하고, 나눈 것을 이어 붙이면 원본과 똑같다.
//   2. **변환하며 나누기** — 소리를 풀어 보고 있으므로 말이 쉬는 곳을 찾아 끊을 수
//      있다. 낱말 한가운데서 끊으면 받아쓰기가 그 말을 빠뜨리거나 지어낸다.

import { SliceReader } from './reader.js';
import { wavHeader } from './audio.js';

const MB = 1000 * 1000;

/**
 * 고를 수 있는 음질.
 *
 * 비트율은 자료를 보고 정했다. Opus 는 말소리에 28~40kbps 를 권하고(RFC 7587),
 * AAC 모노 64kbps 는 채널마다 따지면 스테레오 128kbps 와 같은 몫이다.
 */
export const PRESETS = {
  original: { label: '원본 그대로', note: '음질이 조금도 변하지 않습니다' },
  listen: { label: '감상용', note: '스테레오 AAC 128kbps', codec: 'aac', channels: 2, bitrate: 128000, ext: 'm4a' },
  speech: { label: '말소리용', note: '모노 AAC 64kbps — 대사 듣기·받아쓰기', codec: 'aac', channels: 1, bitrate: 64000, ext: 'm4a' },
  small: { label: '가장 작게', note: '모노 Opus 32kbps — 안 열리는 앱이 있을 수 있습니다', codec: 'opus', channels: 1, bitrate: 32000, ext: 'ogg' },
};

/** 조각마다 그릇에 덧붙는 바이트. 재어 보니 m4a 4.2, ogg 2.3 이었다. 넉넉히 잡는다. */
export const PACKET_OVERHEAD = 5;
const PACKETS_PER_SECOND = { aac: 47, opus: 50 };

/**
 * 실제로 채울 크기. 30MB 로 막는 곳에 30.0MB 를 내밀면 재는 법에 따라 걸린다.
 * 3% 를 비워 두면 1MB 를 백만 바이트로 세든 1,048,576 바이트로 세든 안 걸린다.
 */
export function usableBytes(limitMB) {
  return limitMB ? Math.floor(limitMB * MB * 0.97) : Infinity;
}

/** 이 트랙을 이 음질로 바꿀 때 실제로 쓸 값. 표본율이 낮은 소리에 높은 비트율은 헛것이다. */
export function encodingFor(presetId, { channels = 2, sampleRate = 48000 } = {}) {
  const preset = PRESETS[presetId];
  const count = Math.min(preset.channels, channels || 1);
  // Opus 는 48kHz 로만 돈다. AAC 는 원본을 따르되 48kHz 를 넘기지 않는다.
  const rate = preset.codec === 'aac' && AAC_RATES.includes(sampleRate) ? sampleRate : 48000;
  const perChannel = preset.bitrate / preset.channels;
  const bitrate = Math.round(Math.min(perChannel, preset.codec === 'aac' ? rate * 2.6 : perChannel) * count);
  return { codec: preset.codec, channels: count, sampleRate: rate, bitrate, ext: preset.ext };
}

const AAC_RATES = [48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000];

/** 1초에 몇 바이트가 되나(그릇 몫까지). */
export function byteRate({ codec, bitrate }) {
  return bitrate / 8 + PACKETS_PER_SECOND[codec] * PACKET_OVERHEAD;
}

/**
 * 조금만 낮추면 파일이 하나 줄어드는 경우에 비트율을 맞춘다.
 *
 * 두 시간짜리를 32kbps 로 만들면 29.6MB 라 한 끗 차이로 둘이 된다. 이럴 때
 * 1할까지는 낮춰서 하나로 맞추는 쪽이 낫다. 그보다 많이 낮춰야 하면 안 건드린다.
 */
export function fitBitrate(encoding, seconds, usable) {
  if (!Number.isFinite(usable) || !seconds) return encoding;
  const parts = Math.ceil((byteRate(encoding) * seconds) / usable);
  if (parts < 2) return encoding;
  const overhead = byteRate(encoding) - encoding.bitrate / 8;
  // 마지막 한 끗까지 채우지 않는다. 압축기는 시킨 비트율에서 조금씩 벗어난다.
  const wanted = Math.floor((((usable * (parts - 1) * 0.97) / seconds) - overhead) * 8);
  return wanted >= encoding.bitrate * 0.9 ? { ...encoding, bitrate: wanted } : encoding;
}

/** 받기 전에 보여 줄 어림. */
export function estimate(encoding, seconds, usable) {
  const fitted = fitBitrate(encoding, seconds, usable);
  const bytes = byteRate(fitted) * seconds;
  return { bytes, parts: Math.max(1, Math.ceil(bytes / usable)) };
}

/* ───────────────────────── 원본 그대로 나누기 ───────────────────────── */

/**
 * 꺼낼 계획 하나를 크기 안에 드는 계획 여럿으로 나눈다.
 *
 * 마지막 것만 자투리가 되지 않게 고르게 나눈다.
 */
export async function splitPlan(file, plan, usable) {
  const perSpan = plan.prefix.length + (plan.wrap === 'adts' ? 7 : 0);
  const leadSize = plan.lead?.length ?? 0;
  if (plan.bytes <= usable) {
    // 4GB 를 넘는 WAV 를 통째로 달라면 여기서 못 한다고 알린다(leadFor 가 던진다).
    const lead = plan.wrap === 'wav' ? leadFor(plan, plan.bytes - leadSize) : plan.lead;
    return [{ ...plan, lead, from: 0, to: 1 }];
  }

  const body = plan.bytes - leadSize;
  const room = usable - leadSize;
  const target = body / Math.ceil(body / room);
  const cuts = [0];
  let size = 0;
  for (let at = 0; at < plan.spans.length; at += 1) {
    const next = plan.spans[at].size + perSpan;
    const first = at === cuts[cuts.length - 1];
    if (!first && (size + next > room || size >= target)) {
      const cut = plan.ext === 'thd' || plan.ext === 'mlp'
        ? await majorSyncBefore(file, plan, at, cuts[cuts.length - 1]) : at;
      cuts.push(cut);
      // 뒤로 물렸으면 그만큼은 다음 파일 몫이다.
      size = 0;
      for (let back = cut; back < at; back += 1) size += plan.spans[back].size + perSpan;
    }
    if (first && next > room) throw new Error('조각 하나가 정한 크기보다 큽니다. 크기를 늘려 주세요.');
    size += next;
  }

  return cuts.map((start, index) => {
    const spans = plan.spans.slice(start, cuts[index + 1] ?? plan.spans.length);
    const data = spans.reduce((sum, span) => sum + span.size + perSpan, 0);
    return {
      ...plan,
      spans,
      lead: leadFor(plan, data),
      bytes: data + leadSize,
      from: start / plan.spans.length,
      to: (cuts[index + 1] ?? plan.spans.length) / plan.spans.length,
    };
  });
}

/** 머리말에 적힌 길이는 통째일 때의 것이다. 나눈 파일에 맞게 고쳐 적는다. */
function leadFor(plan, dataSize) {
  if (plan.wrap === 'wav') return wavHeader(plan.wav, dataSize);
  if (plan.wrap !== 'lead') return plan.lead;
  // FLAC: 총 표본 수와 MD5 를 0('모름')으로 비운다. 규격이 허락하는 값이다.
  // 그대로 두면 재생기가 길이를 통째로 알고, 검사기는 깨진 파일이라고 한다.
  const lead = plan.lead.slice();
  const info = lead[0] === 0x66 ? 8 : 4;                    // 'fLaC' 가 붙어 있나
  lead[info + 13] &= 0xf0;
  lead.fill(0, info + 14, info + 34);
  return lead;
}

/**
 * TrueHD 는 아무 데서나 시작할 수 없다. '큰 머리말' 이 든 조각에서만 재생기가
 * 길을 찾는다. 넘지 않도록 앞으로 되짚어 찾는다(보통 수십 조각 안에 하나씩 있다).
 */
async function majorSyncBefore(file, plan, at, floor) {
  const reader = new SliceReader(file, 1 << 16);
  for (let back = at; back > floor; back -= 1) {
    const stored = await reader.read(plan.spans[back].offset, 8);
    const head = new Uint8Array(8);
    head.set(plan.prefix.subarray(0, 8));
    head.set(stored.subarray(0, 8 - Math.min(8, plan.prefix.length)), Math.min(8, plan.prefix.length));
    if (head[4] === 0xf8 && head[5] === 0x72 && head[6] === 0x6f && (head[7] & 0xfe) === 0xba) return back;
  }
  throw new Error('이 소리는 나눌 수 있는 자리를 찾지 못했습니다. 나누지 않고 받아 주세요.');
}

/* ───────────────────────── 변환하며 나누기 ───────────────────────── */

/**
 * 지금 파일을 언제 끊을지 정한다.
 *
 * 압축기는 시킨 비트율을 그대로 지키지 않는다(조용하면 덜, 복잡하면 더 쓴다).
 * 그래서 미리 셈한 시각만 믿지 않고 **실제로 나온 바이트** 를 함께 본다.
 *
 * 끊을 때가 되면 '창' 을 연다. 그 몇 초 안에서 가장 조용한 곳을 찾아 끊는다.
 */
export class PartPacer {
  constructor({ usable, rate, duration }) {
    this.usable = usable;
    this.rate = rate;
    this.duration = duration;
    this.window = Number.isFinite(usable) ? Math.min(20, Math.max(0.5, (0.03 * usable) / rate)) : 0;
    this.begin(0);
  }

  /** 새 파일을 시작한다. `position` 은 전체에서 지금 어디인지(초). */
  begin(position) {
    this.position = position;
    const left = Math.max(0, this.duration - position);
    if (left * this.rate <= this.usable) { this.target = Infinity; return; }
    // 창 절반만큼 늦게 끊을 수 있으므로 그 몫을 비워 둔다.
    const room = this.usable - 0.7 * this.window * this.rate;
    this.target = left / Math.ceil((left * this.rate) / room);
  }

  /** 나온 만큼을 보고 어림을 고친다. */
  observe(bytes, seconds) {
    if (seconds > 20) this.rate = bytes / seconds;
  }

  /** 이제 끊을 자리를 찾아야 하나. `elapsed` 는 이 파일에 담은 초, `bytes` 는 바이트. */
  shouldCut(elapsed, bytes) {
    if (elapsed >= this.target - this.window / 2) return true;
    if (bytes + this.window * this.rate * 1.15 < this.usable) return false;
    // 거의 찼더라도 남은 것이 다 들어가면 끊지 않는다.
    return !this.fits(bytes, this.duration - this.position - elapsed);
  }

  fits(bytes, seconds) {
    return bytes + Math.max(0, seconds) * this.rate * 1.01 <= this.usable;
  }
}

/**
 * 가장 조용한 곳의 자리(표본 번호)를 찾는다.
 *
 * 0.3초를 밀어 가며 소리 크기를 잰다. 비슷하게 조용한 곳이 여럿이면 `ideal` 에
 * 가까운 쪽을 고른다 — 그래야 파일 길이가 고르다.
 */
export function quietest(channels, sampleRate, ideal) {
  const length = channels[0].length;
  const step = Math.max(1, Math.round(sampleRate * 0.02));
  const count = Math.floor(length / step);
  const span = Math.min(15, count);
  if (span < 1) return length;

  const energy = new Float64Array(count);
  for (const data of channels) {
    for (let i = 0; i < count; i += 1) {
      let sum = 0;
      for (let at = i * step; at < (i + 1) * step; at += 1) sum += data[at] * data[at];
      energy[i] += sum;
    }
  }
  const windows = [];
  let sum = 0;
  for (let i = 0; i < count; i += 1) {
    sum += energy[i];
    if (i >= span) sum -= energy[i - span];
    if (i >= span - 1) windows.push({ sum: Math.max(0, sum), at: Math.round((i + 1 - span / 2) * step) });
  }
  const least = Math.min(...windows.map((one) => one.sum));
  // 아주 작은 차이(잡음)로 멀리 가지 않는다. 표본마다 -70dB 남짓은 다 '고요' 로 친다.
  const quiet = least * 1.5 + span * step * channels.length * 1e-7;
  let best = null;
  for (const one of windows) {
    if (one.sum <= quiet && (!best || Math.abs(one.at - ideal) < Math.abs(best.at - ideal))) best = one;
  }
  return best.at;
}

/** 'part1', 열 개가 넘으면 'part01' — 그래야 이름순으로 늘어놓아도 차례가 맞다. */
export function partLabel(index, total) {
  return `part${String(index + 1).padStart(total >= 10 ? 2 : 1, '0')}`;
}
