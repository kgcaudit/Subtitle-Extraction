// 채널을 줄여 섞는다 (5.1 → 스테레오·모노).
//
// 영화의 대사는 거의 **가운데 채널** 에 있다. 흔한 공식대로 섞고 나서 안 터지게
// 전체를 나누면 대사가 7dB 넘게 작아진다. 그래서 크게 섞되, 넘치는 순간에만
// 잠깐 줄인다(리미터). 안 넘치는 소리는 한 톨도 안 건드린다.

const CENTER = Math.SQRT1_2;
const CEILING = 0.98;
/** 줄였던 소리를 1초에 얼마나 되돌리나. 빠르면 소리가 출렁인다. */
const RELEASE_PER_SECOND = 2;

/** 채널 수 → 자리마다 무엇인지. 브라우저가 쓰는(WAVE) 차례다. */
const LAYOUTS = {
  1: ['C'],
  2: ['L', 'R'],
  3: ['L', 'R', 'C'],
  4: ['L', 'R', 'Ls', 'Rs'],
  5: ['L', 'R', 'C', 'Ls', 'Rs'],
  6: ['L', 'R', 'C', 'LFE', 'Ls', 'Rs'],
  7: ['L', 'R', 'C', 'LFE', 'Cs', 'Ls', 'Rs'],
  8: ['L', 'R', 'C', 'LFE', 'Ls', 'Rs', 'Ls', 'Rs'],
};
/** AAC 파일 속 차례. 가운데가 맨 앞이다. 이 차례 그대로 내주는 브라우저가 있을 수 있다. */
const AAC_LAYOUTS = {
  3: ['C', 'L', 'R'],
  4: ['C', 'L', 'R', 'Cs'],
  5: ['C', 'L', 'R', 'Ls', 'Rs'],
  6: ['C', 'L', 'R', 'Ls', 'Rs', 'LFE'],
  8: ['C', 'L', 'R', 'Ls', 'Rs', 'Ls', 'Rs', 'LFE'],
};

const TO_LEFT = { L: 1, C: CENTER, Ls: CENTER, Cs: 0.5 };
const TO_RIGHT = { R: 1, C: CENTER, Rs: CENTER, Cs: 0.5 };

/** 나갈 채널마다, 들어온 채널을 얼마씩 섞을지. */
export function mixMatrix(inputs, outputs, { centerFirst = false } = {}) {
  if (inputs === outputs) {
    return Array.from({ length: outputs }, (_, out) => Array.from({ length: inputs }, (_, at) => +(at === out)));
  }
  if (inputs === 1) return Array.from({ length: outputs }, () => [1]);
  const layout = (centerFirst && AAC_LAYOUTS[inputs]) || LAYOUTS[inputs] || Array(inputs).fill('C');
  // 저음 전용(LFE)은 뺀다. 작은 스피커에서는 안 들리고 자리만 차지한다.
  const left = layout.map((name) => TO_LEFT[name] ?? 0);
  const right = layout.map((name) => TO_RIGHT[name] ?? 0);
  if (outputs >= 2) return [left, right];
  return [left.map((value, at) => (value + right[at]) / 2)];
}

/**
 * 흘러 들어오는 소리를 섞어 내보낸다. 리미터가 앞을 봐야 하므로 한 토막(5ms)을
 * 늘 쥐고 있다가 다음 토막이 오면 내놓는다. 끝나면 `flush` 를 꼭 부른다.
 */
export class Mixer {
  constructor(inputs, outputs, sampleRate, options) {
    this.matrix = mixMatrix(inputs, outputs, options);
    this.block = Math.max(16, Math.round(sampleRate * 0.005));
    this.release = (RELEASE_PER_SECOND * this.block) / sampleRate;
    this.rest = Array.from({ length: outputs }, () => new Float32Array(0));
    this.held = null;
    this.gain = 1;
  }

  /** @param planes 채널마다 하나씩인 Float32Array @returns 섞인 채널들(비어 있을 수 있다) */
  push(planes) {
    const frames = planes[0].length;
    const mixed = this.matrix.map((weights, out) => {
      const line = new Float32Array(this.rest[out].length + frames);
      line.set(this.rest[out]);
      const from = this.rest[out].length;
      weights.forEach((weight, at) => {
        if (!weight) return;
        const source = planes[at];
        for (let i = 0; i < frames; i += 1) line[from + i] += source[i] * weight;
      });
      return line;
    });
    const whole = Math.floor(mixed[0].length / this.block) * this.block;
    this.rest = mixed.map((line) => line.slice(whole));
    const out = [];
    for (let at = 0; at < whole; at += this.block) {
      this.step(mixed.map((line) => line.subarray(at, at + this.block)), out);
    }
    return this.join(out);
  }

  flush() {
    const out = [];
    if (this.rest[0].length) this.step(this.rest, out);
    if (this.held) this.emit(wanted(this.held), out);
    this.held = null;
    return this.join(out);
  }

  step(block, out) {
    if (this.held) this.emit(Math.min(wanted(this.held), wanted(block)), out);
    else this.gain = Math.min(1, wanted(block));
    this.held = block;
  }

  /** 쥐고 있던 토막을 내놓는다. 크기는 지금 값에서 `limit` 로 곧게 옮겨 간다. */
  emit(limit, out) {
    const from = this.gain;
    const to = Math.min(limit, from + this.release, 1);
    out.push(from === 1 && to === 1 ? this.held : this.held.map((line) => {
      const quiet = new Float32Array(line.length);
      for (let i = 0; i < line.length; i += 1) quiet[i] = line[i] * (from + ((to - from) * i) / line.length);
      return quiet;
    }));
    this.gain = to;
  }

  join(blocks) {
    const length = blocks.reduce((sum, block) => sum + block[0].length, 0);
    return this.matrix.map((_, channel) => {
      const line = new Float32Array(length);
      let at = 0;
      for (const block of blocks) { line.set(block[channel], at); at += block[channel].length; }
      return line;
    });
  }
}

function wanted(block) {
  let peak = 0;
  for (const line of block) for (const value of line) { const size = Math.abs(value); if (size > peak) peak = size; }
  return peak > CEILING ? CEILING / peak : 1;
}
