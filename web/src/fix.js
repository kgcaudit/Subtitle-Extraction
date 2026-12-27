// 여러 가지 고침을 **한 번에** 엮는다.
//
// 제목 고치기, 트랙 빼기, 앞뒤 자르기를 하나씩 저장하면 큰 영상을 그때마다 새로
// 써야 한다. 여기서는 계획을 겹쳐 두고 쓰는 일은 마지막에 한 번만 한다.
//
// 앞 단계의 결과는 Blob 으로 이어 준다. Blob 은 원본 조각을 참조만 하므로
// 베끼는 것이 없다. 다만 조각이 수만 개가 되면 읽기가 못 쓸 만큼 느려지므로
// (mkvEdit 의 실측) **고칠 곳이 적은 일부터** 하고, 덩어리마다·블록마다 손대는
// 앞 자르기와 MKV 트랙 빼기는 같은 바탕에서 따로 계획해 마지막에 합친다.
//
// 순서에는 까닭이 하나 더 있다. 사람이 적은 시각은 모두 **원본 기준**이라, 시각을
// 당기는 앞 자르기가 맨 뒤여야 한다.

import { editedBlob, editedSize, solidBlob, writeEdited } from './mkvEdit.js';
import { planCut } from './mkvCut.js';
import { planTailCut } from './mkvTail.js';
import { planMeta } from './mkvMeta.js';
import { planTrim, voidEdits } from './mkvTrim.js';
import { planMp4Cut, planMp4Drop, planMp4Tail } from './mp4Cut.js';

/**
 * 같은 바탕에서 세운 두 계획을 합친다.
 *
 * 둘 다 요소 단위로 고치므로 겹치면 **한쪽이 다른 쪽을 통째로 품는다**(잘려 나간
 * 덩어리 안의 블록, 비운 색인 항목 안의 시각). 바깥 것만 남기면 된다.
 */
export function mergeEdits(first, second) {
  const all = [...first, ...second].sort((a, b) => a.start - b.start || b.length - a.length);
  const out = [];
  let reach = 0;
  for (const edit of all) {
    if (edit.length > 0 && edit.start + edit.length <= reach) continue;
    if (edit.start < reach) throw new Error('고칠 자리가 엇갈립니다.');
    out.push(edit);
    reach = Math.max(reach, edit.start + edit.length);
  }
  return out;
}

/**
 * 고침 계획.
 *
 * changes = { title, tracks: Map, chapters, drop: [트랙 번호], fromMs, untilMs }
 * 적은 것만 한다. 제목·트랙 정보·챕터는 MKV·WebM 만 된다.
 */
export async function planFixes(file, container, changes, { onStep, onProgress } = {}) {
  const isMkv = container === 'mkv';
  const type = file.type || (isMkv ? 'video/x-matroska' : 'video/mp4');
  const { fromMs, untilMs, drop = [] } = changes;
  if (fromMs != null && untilMs != null && fromMs >= untilMs) {
    throw new Error('시작할 곳이 끝낼 곳보다 뒤입니다.');
  }

  let source = file;
  const chain = async (label, plan) => {
    onStep?.(label);
    source = editedBlob(source, (await plan()).edits, type);
  };

  const wantsMeta = changes.title !== undefined || changes.tracks?.size || changes.chapters;
  if (wantsMeta) {
    if (!isMkv) throw new Error('이름·언어·챕터 고치기는 MKV·WebM 만 됩니다.');
    await chain('적힌 것 고치는 중', () => planMeta(source, changes, onProgress));
  }
  if (!isMkv && drop.length) await chain('트랙 빼는 중', () => planMp4Drop(source, drop, onProgress));
  if (untilMs != null) {
    await chain('끝낼 자리 찾는 중', () =>
      (isMkv ? planTailCut : planMp4Tail)(source, untilMs, onProgress));
  }

  let edits = [];
  let cut = null;
  if (fromMs != null) {
    onStep?.('시작할 자리 찾는 중');
    cut = await (isMkv ? planCut : planMp4Cut)(source, fromMs, onProgress);
    edits = cut.edits;
  }
  if (isMkv && drop.length) {
    onStep?.('뺄 트랙 찾는 중');
    edits = mergeEdits(edits, voidEdits(await planTrim(source, drop, onProgress)));
  }

  return {
    source, edits, type,
    cutMs: cut?.cutMs ?? null,
    exact: cut ? cut.prerollMs !== undefined : null,
    newSize: editedSize(edits, source.size),
  };
}

export const fixedBlob = (plan, options) => solidBlob(plan.source, plan.edits, plan.type, options);

export const writeFixed = (plan, writable, options) =>
  writeEdited(plan.source, plan.edits, writable, options);
