// 화면을 새로 입히면서 결과 카드의 모양 규칙이 통째로 빠졌는데, 글자는 다 나오니
// 시험이 모두 통과했다. 코드가 붙이는 이름마다 styles.css 에 규칙이 있는지 본다.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';

const web = new URL('../', import.meta.url);
const read = (name) => readFileSync(new URL(name, web), 'utf8');

test('코드가 붙이는 이름마다 모양 규칙이 있다', () => {
  const css = read('styles.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const names = new Set();
  const collect = (text, pattern) => {
    for (const [, found] of text.matchAll(pattern)) found.split(/\s+/).filter(Boolean).forEach((one) => names.add(one));
  };
  collect(read('index.html'), /class="([^"]+)"/g);
  for (const file of readdirSync(new URL('src/', web)).filter((one) => one.endsWith('.js'))) {
    collect(read(`src/${file}`), /className\s*[=:]\s*'([^']+)'/g);
    collect(read(`src/${file}`), /classList\.(?:add|toggle)\('([^']+)'/g);
  }
  assert.ok(names.size > 40, `이름을 제대로 모으지 못했다: ${names.size}`);
  const bare = [...names].filter((one) => !new RegExp(`\\.${one}(?![\\w-])`).test(css));
  assert.deepEqual(bare, []);
});
