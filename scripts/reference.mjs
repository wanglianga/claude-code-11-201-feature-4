/**
 * 独立参考实现（命令行）：打印题面 ops 序列每个设置下的正确答案，
 * 供人工/脚本核对页面结果。与被测代码完全独立。
 *
 * 运行：npm run reference  [-- --json]
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA = JSON.parse(readFileSync(path.join(ROOT, 'public', 'voices', 'duet-rehearsal.json'), 'utf8'));

const TICKS = DATA.ticksPerBar;
const BARS = DATA.bars;
const A = DATA.first;
const B = DATA.second;
const MAX_A = Math.max(...A.map((n) => n.end - n.start));

const byPitch = new Map();
for (const n of A) {
  if (!byPitch.has(n.pitch)) byPitch.set(n.pitch, []);
  byPitch.get(n.pitch).push(n);
}
for (const arr of byPitch.values()) arr.sort((x, y) => x.start - y.start);

const eff = (s, from, to, shift) => {
  const sb = Math.floor(s.start / TICKS) + 1;
  return sb >= from && sb <= to ? s.pitch + shift : s.pitch;
};

export function solve(from, to, shift) {
  const barCounts = new Array(BARS + 1).fill(0);
  const pairsByBar = new Map();
  const pairs = [];
  for (const s of B) {
    const p = eff(s, from, to, shift);
    for (const a of byPitch.get(p) || []) {
      if (a.start >= s.end) continue;
      if (a.start < s.start - (MAX_A - 1)) continue;
      if (!(a.start < s.end && s.start < a.end)) continue;
      const o0 = Math.max(a.start, s.start);
      const o1 = Math.min(a.end, s.end);
      pairs.push({ firstId: a.id, secondId: s.id, pitch: a.pitch, overlapStart: o0, overlapEnd: o1 });
      const b0 = Math.floor(o0 / TICKS) + 1;
      const b1 = Math.floor((o1 - 1) / TICKS) + 1;
      for (let b = b0; b <= b1; b += 1) barCounts[b] += 1;
    }
  }
  for (let b = 1; b <= BARS; b += 1) {
    pairsByBar.set(
      b,
      pairs.filter((p) => {
        const b0 = Math.floor(p.overlapStart / TICKS) + 1;
        const b1 = Math.floor((p.overlapEnd - 1) / TICKS) + 1;
        return b >= b0 && b <= b1;
      }),
    );
  }
  return { total: pairs.length, barCounts, pairsByBar, pairs };
}

const OPS = [
  [5, 20, 0],
  [5, 20, 2],
  [5, 20, -3],
  [17, 32, -3],
  [65, 80, -3],
  [65, 80, 2],
  [5, 20, 2],
  [17, 32, 2],
  [5, 20, 0],
];

const out = OPS.map(([from, to, shift]) => {
  const r = solve(from, to, shift);
  return {
    from,
    to,
    shift,
    total: r.total,
    bar17: r.barCounts[17],
    bar65: r.barCounts[65],
    pairs17: r.pairsByBar.get(17),
    pairs65: r.pairsByBar.get(65),
  };
});

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(out, null, 2));
} else {
  for (const o of out) {
    console.log(
      `第二声部 ${o.from}–${o.to} 小节 ${o.shift >= 0 ? '+' : ''}${o.shift} 半音：全谱 ${o.total} 对，第17小节 ${o.bar17} 对，第65小节 ${o.bar65} 对`,
    );
  }
  const chk = solve(17, 32, -3);
  console.log('\n17–32 −3 时第 17 小节同音对：');
  for (const p of chk.pairsByBar.get(17)) console.log(`  ${p.firstId} ↔ ${p.secondId}  音高 ${p.pitch}  重叠 ${p.overlapStart}–${p.overlapEnd}`);
  const c65 = solve(65, 80, 2);
  console.log('\n65–80 +2 时第 65 小节同音对：');
  for (const p of c65.pairsByBar.get(65)) console.log(`  ${p.firstId} ↔ ${p.secondId}  音高 ${p.pitch}  重叠 ${p.overlapStart}–${p.overlapEnd}`);
}
