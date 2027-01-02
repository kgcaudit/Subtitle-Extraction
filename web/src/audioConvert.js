// 소리 트랙을 다른 음질로 **바꾸고**, 정한 크기를 넘으면 나눈다.
//
// 원본을 그대로 꺼내는 일(audio.js)과 달리 소리를 풀었다가 다시 압축한다. 그 일은
// 브라우저에 든 압축기(WebCodecs)가 하고, 브라우저가 못 하는 것만 작은 프로그램을
// 더 불러 채운다 — AC-3·E-AC-3·DTS 는 사파리도 크롬도 풀 줄 모르고, AAC 로
// 압축하는 것도 못 하는 브라우저가 있다.
//
// 여기까지 오는 사람만 받도록, 필요할 때 비로소 불러온다(Mediabunny, MPL-2.0).
//
// 파일 전체를 메모리에 올리지 않는다. 풀고-섞고-압축하는 것을 흘려보내며 하고,
// 파일 하나가 다 되면 Blob 으로 굳혀 넘긴다.

import { loadScript } from './config.js';
import { Mixer } from './audioMix.js';
import { PACKET_OVERHEAD, PartPacer, byteRate, encodingFor, fitBitrate, quietest } from './audioSplit.js';

const VENDOR = new URL('../vendor/', import.meta.url).href;

const loading = new Map();
function need(name) {
  if (!loading.has(name)) {
    const wait = loadScript(`${VENDOR}${name}.js`).catch((error) => { loading.delete(name); throw error; });
    loading.set(name, wait);
  }
  return loading.get(name);
}

/** 브라우저도 덧붙인 프로그램도 못 푸는 것. */
const CANNOT_DECODE = {
  A_TRUEHD: 'TrueHD 는 변환할 수 없습니다',
  A_MLP: 'MLP 는 변환할 수 없습니다',
  A_ALAC: 'ALAC 은 변환할 수 없습니다',
  alac: 'ALAC 은 변환할 수 없습니다',
  A_REAL: 'RealAudio 는 변환할 수 없습니다',
};

const DOLBY = /^(A_E?AC3|ac-3|ec-3)/;
const DTS = /^(A_DTS|dts[a-z])/;

/** 이 트랙을 변환할 수 있나. 못 하면 까닭을 돌려준다. */
export function convertSupport(track) {
  if (!track || track.kind !== 'audio') return { ok: false, why: '소리 트랙이 아닙니다' };
  if (track.encoding === 'other') return { ok: false, why: '압축되거나 암호가 걸린 트랙입니다' };
  const id = track.codecId || '';
  for (const [name, why] of Object.entries(CANNOT_DECODE)) if (id.startsWith(name)) return { ok: false, why };
  // 돌비와 DTS, PCM 은 덧붙인 프로그램이 푼다. 나머지는 브라우저가 풀어야 한다.
  if (!DOLBY.test(id) && !DTS.test(id) && !id.startsWith('A_PCM') && typeof globalThis.AudioDecoder === 'undefined') {
    return { ok: false, why: '이 브라우저는 소리 변환을 못 합니다. 아이폰은 iOS 26 부터 됩니다' };
  }
  return { ok: true };
}

/** 이 브라우저가 이 음질로 압축할 수 있나. AAC 는 덧붙인 프로그램이 있어 늘 된다. */
export async function canEncode({ codec, channels, sampleRate, bitrate }) {
  if (codec === 'aac') return true;
  try {
    const answer = await globalThis.AudioEncoder?.isConfigSupported({
      codec, numberOfChannels: channels, sampleRate, bitrate,
    });
    return Boolean(answer?.supported);
  } catch {
    return false;
  }
}

async function prepare(track, encoding) {
  await need('mediabunny');
  const lib = globalThis.Mediabunny;
  if (DOLBY.test(track.codecId)) {
    await need('mediabunny-ac3');
    globalThis.MediabunnyAc3.registerAc3Decoder();
  }
  if (DTS.test(track.codecId)) {
    await need('mediabunny-dts');
    globalThis.MediabunnyDts.registerDtsDecoder();
  }
  if (encoding.codec === 'aac' && !(await lib.canEncodeAudio('aac', {
    numberOfChannels: encoding.channels, sampleRate: encoding.sampleRate, bitrate: encoding.bitrate,
  }))) {
    await need('mediabunny-aac-encoder');
    globalThis.MediabunnyAacEncoder.registerAacEncoder();
  }
  return lib;
}

/* ───────────────────────── 5.1 의 채널 차례 ───────────────────────── */

/**
 * **가운데 채널에서만** 1kHz 가 울리는 0.1초짜리 5.1 AAC.
 *
 * AAC 는 파일 속 차례(가운데가 맨 앞)와 브라우저가 약속한 차례(왼쪽이 맨 앞)가
 * 다르다. 바꿔 주지 않는 브라우저에서 그대로 섞으면 대사가 왼쪽으로 쏠린다. 이름을
 * 보고 짐작하는 대신, 이것을 풀게 해서 어느 자리에서 소리가 나는지 본다.
 */
const PROBE = [
  '3gIATGF2YzYwLjMxLjEwMgACSJRYkNZUO+//96iq+vnrqeNS5cBIxiJjEsljyOQygSEhISEhLU7TyjeWTA/jYzJGMvyk2WJZTGzYMDAyIGBgY2bBgZEDAxshEARgjARiAIwRgYRgABw=',
  'AVaI2KWmVplcf1/7/X+n/j4n/l//Z+H/z//b6BKjN7RwNc+gtCrk4JE8/rnQZ+Ikt8Dh4JceLihGz2LDJ5iaRDTIL5YSm1yOK4t6DV9RGWLrG/fxRcfg4oRs5HCFJ8py1Sk3fNF5RZCIAjBGAjEARgjAwjAADg==',
  'AOzqLax36f6+Nbr674k95XmtaAieoRxegIoYRfCaWkUU6UMmandnYBIRPuX64khVDwCek3pL4x4yp0klkJIQSQckYpIYqaizUmQq8MJHcTpxxxZkJ68JMHE2xxxZgIhEARgjARiAIwRgYRgABw==',
  'AQIqLEx7GiH/l/6VWby8ffxq5d3AKMRIUkUzs7Ozs7O2GL2RdUI9a+GJD8UX18IcC4bLkn2ZchTAwMDAwMDAwMDAwMDAwMDAwMDAxCIAjBGAjEARgjAwjAADgA==',
  'ANIqLERLLBCKr/4zM1qvl8S73cuD9NdIK2BPonnnnkCNuQOOJHnBAN4hv/k2R+Wn4JSOM5RKqP3mgTQTQTQTQTQTQTeeeeeeeeeeeeeIRAEYIwEYgCMEYGEYAAc=',
];
const PROBE_CONFIG = new Uint8Array([0x11, 0xb0]);          // AAC-LC · 48kHz · 5.1

/** 채널마다 잰 크기를 보고 가운데 소리가 맨 앞에서 나는지. */
export function centerComesFirst(energies) {
  const loudest = energies.indexOf(Math.max(...energies));
  return loudest === 0 && energies[0] > 0;
}

let probed = null;
function aacCenterFirst() {
  probed ??= (async () => {
    const energies = new Array(6).fill(0);
    const decoder = new AudioDecoder({
      output: (data) => {
        for (let at = 0; at < Math.min(6, data.numberOfChannels); at += 1) {
          const line = new Float32Array(data.numberOfFrames);
          data.copyTo(line, { planeIndex: at, format: 'f32-planar' });
          for (const value of line) energies[at] += value * value;
        }
        data.close();
      },
      error: () => {},
    });
    decoder.configure({ codec: 'mp4a.40.2', numberOfChannels: 6, sampleRate: 48000, description: PROBE_CONFIG });
    PROBE.forEach((frame, index) => decoder.decode(new EncodedAudioChunk({
      type: 'key', timestamp: index * 21333, data: Uint8Array.from(atob(frame), (one) => one.charCodeAt(0)),
    })));
    await decoder.flush();
    decoder.close();
    return centerComesFirst(energies);
  })().catch(() => false);
  return probed;
}

/* ───────────────────────── 나오는 바이트 받기 ───────────────────────── */

/**
 * 흘러나오는 바이트를 Blob 으로 굳혀 쌓는다. 그릇에 따라서는 다 쓰고 나서 앞쪽
 * 크기 칸을 고쳐 쓰므로, 지나간 자리에 다시 쓰는 것도 받아 준다.
 */
export class BlobSink {
  constructor() { this.pieces = []; this.size = 0; this.patches = []; }

  write(data, position) {
    if (position > this.size) throw new Error('빈 자리를 건너뛰어 쓸 수 없습니다');
    const over = Math.min(data.length, this.size - position);
    if (over) this.patches.push({ position, data: data.slice(0, over) });
    if (over < data.length) {
      this.pieces.push(new Blob([data.subarray(over)]));
      this.size += data.length - over;
    }
  }

  blob(type) {
    let whole = new Blob(this.pieces);
    for (const { position, data } of this.patches) {
      whole = new Blob([whole.slice(0, position), data, whole.slice(position + data.length)]);
    }
    return new Blob([whole], { type });
  }
}

const MIME = { m4a: 'audio/mp4', ogg: 'audio/ogg' };
/** 이보다 작을 것이 분명하면 목차를 앞에 둔다(메모리에 쥐고 있어야 해서 크면 못 한다). */
const IN_MEMORY = 64e6;

/** 파일 하나를 쓰는 중인 상태. */
class PartWriter {
  constructor(lib, encoding, usable) {
    this.encoding = encoding;
    this.sink = new BlobSink();
    this.seconds = 0;                                       // 압축기에 넣은 길이
    this.packed = 0;                                        // 압축되어 나온 길이
    this.bytes = 3000;                                      // 머리말 몫부터 센다
    const target = new lib.StreamTarget(new WritableStream({
      write: ({ data, position }) => this.sink.write(data, position),
    }));
    this.output = new lib.Output({
      format: encoding.ext === 'ogg'
        ? new lib.OggOutputFormat()
        : new lib.Mp4OutputFormat({ fastStart: usable <= IN_MEMORY ? 'in-memory' : false }),
      target,
    });
    this.source = new lib.AudioSampleSource({
      codec: encoding.codec,
      bitrate: encoding.bitrate,
      transform: { sampleRate: encoding.sampleRate },
      onEncodedPacket: (packet) => {
        this.bytes += packet.byteLength + PACKET_OVERHEAD;
        this.packed += packet.duration;
      },
    });
    this.output.addAudioTrack(this.source);
    this.lib = lib;
    this.started = this.output.start();
  }

  /** 지금까지의 크기. 압축기 안에 든 것은 아직 안 나왔으므로 어림해 더한다. */
  size(rate) { return this.bytes + Math.max(0, this.seconds - this.packed) * rate; }

  async add(channels, sampleRate) {
    const frames = channels[0].length;
    if (!frames) return;
    await this.started;
    const data = new Float32Array(frames * channels.length);
    channels.forEach((line, at) => data.set(line, at * frames));
    const sample = new this.lib.AudioSample({
      data, format: 'f32-planar', numberOfChannels: channels.length, sampleRate, timestamp: this.seconds,
    });
    this.seconds += frames / sampleRate;
    try { await this.source.add(sample); } finally { sample.close(); }
  }

  async finish() {
    await this.started;
    await this.output.finalize();
    return this.sink.blob(MIME[this.encoding.ext]);
  }

  cancel() { return this.output.cancel().catch(() => {}); }
}

/* ───────────────────────── 변환 ───────────────────────── */

/** 한 번에 압축기로 넘기는 길이(초). 너무 잘면 느리고 너무 길면 크기를 늦게 안다. */
const STEP_SECONDS = 0.5;

/**
 * 트랙 하나를 변환한다. 파일이 하나씩 다 되는 대로 `onPart` 로 넘긴다.
 *
 * @param file 원본 @param track structure.tracks 의 하나
 * @param options.preset 음질 이름 @param options.usable 파일 하나에 담을 바이트(없으면 Infinity)
 * @param options.durationMs 영상 길이. 몇 개로 나눌지 고르게 잡는 데 쓴다.
 * @returns 만든 파일 수
 */
export async function convertAudio(file, track, {
  preset, usable = Infinity, durationMs = 0, onPart, onProgress, signal,
}) {
  const stopIfAsked = () => { if (signal?.aborted) throw new DOMException('사용자가 멈췄습니다', 'AbortError'); };
  const wantedEncoding = encodingFor(preset, track.audio ?? {});
  const lib = await prepare(track, wantedEncoding);
  stopIfAsked();

  const input = new lib.Input({ source: new lib.BlobSource(file), formats: lib.ALL_FORMATS });
  let writer = null;
  try {
    const source = (await input.getAudioTracks()).find((one) => one.id === track.id);
    if (!source) throw new Error('파일에서 이 소리 트랙을 찾지 못했습니다');
    if (!(await source.canDecode())) {
      throw new Error(`이 브라우저는 ${track.codec || '이 소리'} 를 풀지 못합니다`);
    }

    const duration = durationMs / 1000 || await source.computeDuration();
    const encoding = fitBitrate(wantedEncoding, duration, usable);
    const pacer = new PartPacer({ usable, rate: byteRate(encoding), duration });

    let rate = 0;                                           // 원본 표본율
    let mixer = null;
    let heard = 0;                                          // 지금까지 받은 표본 수(빈 곳 포함)
    let queue = [];                                         // 섞었지만 아직 안 압축한 것
    let queued = 0;
    let done = 0;                                           // 앞 파일들에 담은 길이(초)
    let made = 0;
    writer = new PartWriter(lib, encoding, usable);

    /** 줄에서 표본 `frames` 개를 꺼낸다. */
    const take = (frames) => {
      const out = Array.from({ length: encoding.channels }, () => new Float32Array(frames));
      let at = 0;
      while (at < frames) {
        const head = queue[0];
        const size = Math.min(head[0].length, frames - at);
        head.forEach((line, channel) => out[channel].set(line.subarray(0, size), at));
        if (size === head[0].length) queue.shift();
        else queue[0] = head.map((line) => line.subarray(size));
        at += size;
      }
      queued -= frames;
      return out;
    };
    const put = (channels) => {
      if (channels[0].length) { queue.push(channels); queued += channels[0].length; }
    };
    const closePart = async () => {
      const blob = await writer.finish();
      const part = { blob, index: made, from: done, to: done + writer.seconds, encoding };
      made += 1;
      done = part.to;
      writer = null;
      await onPart(part);
    };

    /** 쌓인 것을 압축기로 넘긴다. 끊을 때가 되면 창이 찰 때까지 기다렸다 끊는다. */
    const drain = async (ended) => {
      const step = Math.round(STEP_SECONDS * rate);
      for (;;) {
        stopIfAsked();
        if (!queued) return;
        pacer.observe(writer.bytes, writer.packed);
        const size = writer.size(pacer.rate);
        if (pacer.shouldCut(writer.seconds, size)) {
          const window = Math.round(pacer.window * rate);
          if (!ended && queued < window) return;
          if (!(ended && pacer.fits(size, queued / rate))) {
            const look = take(Math.min(window, queued));
            // 시각으로 끊는 것이면 창 한가운데가 제자리이고, 크기 때문이면 늦을수록 좋다.
            const ideal = Number.isFinite(pacer.target)
              ? Math.round((pacer.target - writer.seconds) * rate) : look[0].length;
            const cut = quietest(look, rate, Math.max(0, Math.min(look[0].length, ideal)));
            await writer.add(look.map((line) => line.slice(0, cut)), rate);
            const left = look.map((line) => line.slice(cut));
            await closePart();
            if (left[0].length) { queue.unshift(left); queued += left[0].length; }
            writer = new PartWriter(lib, encoding, usable);
            pacer.begin(done);
            continue;
          }
        }
        if (queued < step && !(ended && queued)) return;
        await writer.add(take(Math.min(step, queued)), rate);
        onProgress?.(Math.min(1, (done + writer.seconds) / (duration || 1)));
      }
    };

    for await (const sample of new lib.AudioSampleSink(source).samples()) {
      try {
        if (!mixer) {
          rate = sample.sampleRate;
          const centerFirst = /^(A_AAC|mp4a)/.test(track.codecId ?? '') && sample.numberOfChannels > 2 && encoding.channels < sample.numberOfChannels
            && typeof AudioDecoder !== 'undefined' && await aacCenterFirst();
          mixer = new Mixer(sample.numberOfChannels, encoding.channels, rate, { centerFirst });
        } else if (sample.sampleRate !== rate) {
          throw new Error('소리 도중에 표본율이 바뀌어 변환할 수 없습니다');
        }
        // 소리가 늦게 시작하거나 중간이 비면 그만큼 조용히 채운다. 안 채우면 받아쓴
        // 시각이 영상과 어긋난다. 0초보다 앞선 것은 재생기도 안 들려주므로 버린다.
        const begin = Math.round(sample.timestamp * rate);
        const gap = begin - heard;
        if (gap > rate * 0.05) {
          let left = gap;
          while (left > 0) {
            const size = Math.min(left, rate);
            put(mixer.push(Array.from({ length: sample.numberOfChannels }, () => new Float32Array(size))));
            left -= size;
            await drain(false);
          }
          heard = begin;
        }
        const skip = heard === 0 && begin < 0 ? Math.min(sample.numberOfFrames, -begin) : 0;
        if (skip < sample.numberOfFrames) {
          const planes = Array.from({ length: sample.numberOfChannels }, (_, at) => {
            const line = new Float32Array(sample.numberOfFrames - skip);
            sample.copyTo(line, { planeIndex: at, format: 'f32-planar', frameOffset: skip });
            return line;
          });
          heard += planes[0].length;
          put(mixer.push(planes));
        }
      } finally {
        sample.close();
      }
      await drain(false);
    }
    if (!mixer) throw new Error('이 트랙에서 소리를 찾지 못했습니다');
    put(mixer.flush());
    await drain(true);
    // 꼭 끝에서 끊겼으면 빈 파일이 하나 남는다. 버린다.
    if (writer.seconds || !made) await closePart();
    else { await writer.cancel(); writer = null; }
    return made;
  } catch (error) {
    await writer?.cancel();
    throw error;
  } finally {
    input.dispose?.();
  }
}
