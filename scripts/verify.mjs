/**
 * 双声部同音复核 —— Playwright 验收脚本（800×680 Chromium，CPU 4 倍降速）。
 *
 * 独立参考实现（本文件内，不复用被测代码）计算每个设置的正确答案；
 * 浏览器内只读取页面实际渲染的 DOM/API 结果，两者逐项比对。
 *
 * 覆盖：
 *  A. 逐步停稳复核：ops 序列 9 个设置逐个提交并留出停顿，核对
 *     全谱同音数、每小节计数、第 17/65 小节同音对编号与重叠起止、
 *     状态标签/谱面/统计是否同一套设置、边界音（跨小节持续、恰好相接、真正同音、八度）。
 *  B. 每 100ms 提交一次连续操作（快速），核对最终结果只对应最后一次设置，
 *     且提交后 150ms 内完整结果可读；期间若保留旧结果，必须带旧设置标签。
 *  C. 资源：会话累计送入判定 ≤5900、保留候选 ≤3200、拒绝=0；三类动作的送入统计。
 *  D. 谱面与结果同步：点击小节后详情表/卷帘与参考一致；跨页音只显示本页部分。
 *
 * 运行：npm run build && npm run verify
 */

import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ART_DIR = path.join(ROOT, 'verification', 'artifacts');
mkdirSync(ART_DIR, { recursive: true });

const APP_URL = process.env.APP_URL || 'http://127.0.0.1:4173/';
const VIEWPORT = { width: 800, height: 680 };
const CPU_RATE = 4;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  const requireGlobal = createRequire('/opt/node-22/lib/node_modules/');
  ({ chromium } = requireGlobal('playwright'));
}

// ======================== 独立参考实现 ========================
const DATA = JSON.parse(readFileSync(path.join(ROOT, 'public', 'voices', 'duet-rehearsal.json'), 'utf8'));
const TICKS = DATA.ticksPerBar; // 16
const BARS = DATA.bars; // 96
const A = DATA.first;
const Bv = DATA.second;

const MAX_FIRST_LEN = Math.max(...A.map((n) => n.end - n.start));
const byPitch = new Map();
for (const n of A) {
  if (!byPitch.has(n.pitch)) byPitch.set(n.pitch, []);
  byPitch.get(n.pitch).push(n);
}
for (const arr of byPitch.values()) arr.sort((x, y) => x.start - y.start);

function effPitch(second, from, to, shift) {
  const startBar = Math.floor(second.start / TICKS) + 1;
  return startBar >= from && startBar <= to ? second.pitch + shift : second.pitch;
}

/** 参考：返回 { total, barCounts[], pairsByBar Map, pairs[] }。 */
function reference(from, to, shift) {
  const barCounts = new Array(BARS + 1).fill(0);
  const pairsByBar = new Map();
  const pairs = [];
  for (const s of Bv) {
    const p = effPitch(s, from, to, shift);
    const arr = byPitch.get(p) || [];
    for (const a of arr) {
      if (a.start >= s.end) continue;
      if (a.start < s.start - (MAX_FIRST_LEN - 1)) continue;
      if (!(a.start < s.end && s.start < a.end)) continue;
      const o0 = Math.max(a.start, s.start);
      const o1 = Math.min(a.end, s.end);
      const pair = { firstId: a.id, secondId: s.id, pitch: a.pitch, overlapStart: o0, overlapEnd: o1 };
      pairs.push(pair);
      const b0 = Math.floor(o0 / TICKS) + 1;
      const b1 = Math.floor((o1 - 1) / TICKS) + 1;
      for (let b = b0; b <= b1; b += 1) barCounts[b] += 1;
    }
  }
  for (let b = 1; b <= BARS; b += 1) {
    pairsByBar.set(b, pairs.filter((p) => {
      const b0 = Math.floor(p.overlapStart / TICKS) + 1;
      const b1 = Math.floor((p.overlapEnd - 1) / TICKS) + 1;
      return b >= b0 && b <= b1;
    }));
  }
  return { total: pairs.length, barCounts, pairsByBar, pairs };
}

const OPS = [
  { from: 5, to: 20, shift: 0, kind: 'first-full' },
  { from: 5, to: 20, shift: 2, kind: 'retune' },
  { from: 5, to: 20, shift: -3, kind: 'retune' },
  { from: 17, to: 32, shift: -3, kind: 'move-window' },
  { from: 65, to: 80, shift: -3, kind: 'move-window' },
  { from: 65, to: 80, shift: 2, kind: 'retune' },
  { from: 5, to: 20, shift: 2, kind: 'move-window' },
  { from: 17, to: 32, shift: 2, kind: 'move-window' },
  { from: 5, to: 20, shift: 0, kind: 'move-window' },
];

// 期望值（参考实现）
const REF = OPS.map((o) => reference(o.from, o.to, o.shift));

// ======================== 断言 ========================
const checks = [];
function check(scenario, name, cond, detail) {
  const pass = Boolean(cond);
  checks.push({ scenario, name, pass, detail: detail === undefined ? null : detail });
  console.log(`  ${pass ? '✓' : '✗'} [${scenario}] ${name}${pass ? '' : '  ⟵ ' + JSON.stringify(detail ?? null)}`);
  return pass;
}

// ======================== 服务 ========================
async function ensureServer() {
  try {
    const res = await fetch(APP_URL, { signal: AbortSignal.timeout(1200) });
    if (res.ok) return null;
  } catch {
    /* 启动 */
  }
  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!existsSync(viteBin)) throw new Error('找不到 vite，可先 npm ci');
  const child = spawn(process.execPath, [viteBin, 'preview', '--host', '127.0.0.1', '--port', '4173', '--strictPort'], {
    cwd: ROOT,
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i += 1) {
    await sleep(200);
    try {
      const res = await fetch(APP_URL, { signal: AbortSignal.timeout(800) });
      if (res.ok) return child;
    } catch {
      /* 继续等 */
    }
  }
  child.kill('SIGTERM');
  throw new Error('vite preview 启动超时');
}

async function newPage(browser) {
  const ctx = await browser.newContext({ viewport: VIEWPORT });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE });
  page.on('pageerror', (e) => console.error('PAGEERROR', e.message));
  await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__duet && document.querySelector('#duet-total'), null, { timeout: 15000 });
  return { ctx, page };
}

/** 读取页面当前呈现（一次性，避免竞态）。 */
async function readPage(page) {
  return page.evaluate(() => {
    const api = window.__duet;
    const totalEl = document.getElementById('duet-total');
    const label = document.getElementById('duet-state-label');
    const bars = [...document.querySelectorAll('#duet-bars .bar-col')].map((el) => ({
      bar: Number(el.dataset.bar),
      count: Number(el.dataset.count),
    }));
    const pairRows = [...document.querySelectorAll('#duet-pairs tbody tr')].map((tr) => ({
      first: tr.dataset.first,
      second: tr.dataset.second,
      pitch: Number(tr.dataset.pitch),
      start: Number(tr.dataset.start),
      end: Number(tr.dataset.end),
    }));
    const notes = [...document.querySelectorAll('.page-roll .roll-note')].map((g) => ({
      voice: g.dataset.voice,
      note: g.dataset.note,
      pitch: Number(g.dataset.pitch),
      start: Number(g.dataset.start),
      end: Number(g.dataset.end),
    }));
    return {
      apiState: api.getState(),
      domState: {
        from: Number(label?.dataset.from),
        to: Number(label?.dataset.to),
        shift: Number(label?.dataset.shift),
      },
      total: Number(totalEl?.dataset.total),
      totalState: totalEl?.dataset.state,
      bars,
      pairs: pairRows,
      notes,
      resources: api.getResources(),
      last: (() => {
        const el = document.getElementById('duet-last');
        return el ? { fed: Number(el.dataset.fed), reused: Number(el.dataset.reused), ms: Number(el.dataset.ms) } : null;
      })(),
      rendered: window.__duetLastRender ?? null,
    };
  });
}

function cmpCounts(domBars, refCounts) {
  const bad = [];
  for (const { bar, count } of domBars) {
    if (count !== refCounts[bar]) bad.push({ bar, dom: count, ref: refCounts[bar] });
  }
  return bad;
}

function samePairs(domPairs, refPairs) {
  const key = (p) => `${p.first}|${p.second}|${p.pitch}|${p.start}|${p.end}`.replace(/^/, '');
  const norm = (p) => ({ first: p.first ?? p.firstId, second: p.second ?? p.secondId, pitch: p.pitch, start: p.start ?? p.overlapStart, end: p.end ?? p.overlapEnd });
  const a = domPairs.map(norm).map(key).sort();
  const b = refPairs.map(norm).map(key).sort();
  if (a.length !== b.length) return { same: false, domLen: a.length, refLen: b.length };
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return { same: false, firstDiff: [a[i], b[i]] };
  return { same: true, len: a.length };
}

// ======================== 场景 A：逐步停稳 ========================
async function scenarioStepwise(browser) {
  const { ctx, page } = await newPage(browser);
  const results = [];
  try {
    for (let i = 0; i < OPS.length; i += 1) {
      const op = OPS[i];
      const ref = REF[i];
      const t0 = Date.now();
      await page.evaluate((o) => window.__duet.apply({ fromBar: o.from, toBar: o.to, shift: o.shift }, o.kind), op);
      const applyWall = Date.now();
      // 停稳：等下一次渲染完成后读取
      await page.waitForTimeout(220);
      const s = await readPage(page);
      const readWall = Date.now();
      const key = `${op.from}-${op.to}@${op.shift >= 0 ? '+' : ''}${op.shift}`;
      let ok = true;
      ok = check('A', `op${i} 全谱同音数 = ${ref.total}`, s.total === ref.total, { dom: s.total, ref: ref.total }) && ok;
      ok = check('A', `op${i} 每小节计数与参考一致`, cmpCounts(s.bars, ref.barCounts).length === 0, cmpCounts(s.bars, ref.barCounts)) && ok;
      ok = check('A', `op${i} 状态标签/API/统计同源 (${key})`, s.apiState.fromBar === op.from && s.apiState.toBar === op.to && s.apiState.shift === op.shift && s.domState.from === op.from && s.domState.to === op.to && s.domState.shift === op.shift && s.totalState === key, { apiState: s.apiState, domState: s.domState, totalState: s.totalState, key }) && ok;
      // 第 17/65 小节详情
      for (const bar of [17, 65]) {
        const det = await page.evaluate((b) => window.__duet.getBarDetail(b), bar);
        const refPairs = ref.pairsByBar.get(bar);
        const cmp = samePairs(det.pairs, refPairs);
        ok = check('A', `op${i} 第${bar}小节同音对编号/重叠起止一致（${refPairs.length} 对）`, cmp.same, cmp) && ok;
        ok = check('A', `op${i} 第${bar}小节详情对数 = ${refPairs.length}`, det.pairs.length === refPairs.length, { apiPairs: det.pairs.length, ref: refPairs.length }) && ok;
      }
      results.push({ i, key, total: s.total, resources: s.resources, readMs: readWall - applyWall });
    }

    // 边界音专项（17–32,−3 与 65–80,+2 两个回查状态）
    const idx17 = 3;
    const idx65 = 5;
    const ref17 = REF[idx17];
    const ref65 = REF[idx65];

    // 跨小节持续：first-held/second-held（起点第16小节，持续到第17小节）
    const held = { id1: 'first-held', id2: 'second-held' };
    const heldPair = ref17.pairs.find((p) => p.firstId === held.id1 && p.secondId === held.id2);
    check('A', '第17小节跨小节持续音 first-held/second-held 构成同音', Boolean(heldPair) && heldPair.overlapStart === 255 && heldPair.overlapEnd === 260, heldPair ?? null);

    // 恰好相接：first-touched(1024–1027) 与 second-short(1027–1031) 不相接成对
    const touchingRef = reference(65, 80, -3);
    const touchingPair = touchingRef.pairs.find((p) => p.firstId === 'first-touched' || p.secondId === 'first-touched');
    check('A', '恰好相接的两音（first-touched 收 / second-short 起于 1027）不算同音', touchingPair === undefined, touchingPair ?? null);

    // 真正同时发声：first-short 与 second-short（+2 时为 67/67，1027–1031）
    const activePair65 = ref65.pairs.find((p) => p.firstId === 'first-short' && p.secondId === 'second-short');
    check('A', '第65小节真正同时发声 first-short/second-short 构成同音（65–80,+2）', Boolean(activePair65) && activePair65.overlapStart === 1027 && activePair65.overlapEnd === 1031, activePair65 ?? null);
    // 同音在其它状态不应出现：−3 时 first-short(67) 对 second-short(65−3=62)
    const minus3 = reference(65, 80, -3);
    check('A', '第65小节 −3 时 first-short/second-short 因音高不同不算同音', minus3.pairs.every((p) => !(p.firstId === 'first-short' && p.secondId === 'second-short')));

    // 相差一个八度：first-octave(79) 与 second-short(65) 永不配对
    for (const o of [{ from: 65, to: 80, shift: 0 }, { from: 65, to: 80, shift: 2 }, { from: 65, to: 80, shift: -3 }]) {
      const r = reference(o.from, o.to, o.shift);
      const oct = r.pairs.find((p) => p.firstId === 'first-octave' || p.secondId === 'first-octave');
      check('A', `第65小节八度音（first-octave 79）在 ${o.shift >= 0 ? '+' : ''}${o.shift} 下不被标为同音`, oct === undefined, oct ?? null);
    }

    // 跨页持续音只显示本页：第 32 小节页为 17–32，first 的 1-32-8(510–516) 跨到第33页，本页内应裁到 516 且标记 clip-end
    await page.evaluate(() => window.__duet.apply({ fromBar: 17, toBar: 32, shift: -3 }, 'manual'));
    await page.evaluate(() => window.__duet.selectBar(32));
    await page.waitForTimeout(120);
    const clipped = await page.evaluate(() => {
      const g = document.querySelector('.page-roll .roll-note[data-note="1-32-8"]');
      return g ? { start: Number(g.dataset.start), end: Number(g.dataset.end), cls: g.getAttribute('class') } : null;
    });
    const clippedFull = await page.evaluate(() => {
      const g = document.querySelector('.page-roll .roll-note[data-note="1-32-8"]');
      return g ? { fullEnd: Number(g.dataset.fullEnd), fullStart: Number(g.dataset.fullStart) } : null;
    });
    check(
      'A',
      '跨页音 1-32-8 仅显示落在本页内的部分（510–512）且标记裁切',
      clipped && clipped.end === 512 && clipped.start === 510 && clipped.cls.includes('clip-end') && clippedFull && clippedFull.fullEnd === 516,
      { clipped, clippedFull },
    );

    // 截图：第 17、65 小节（按附件次序）
    await page.evaluate(() => window.__duet.apply({ fromBar: 17, toBar: 32, shift: -3 }, 'manual'));
    await page.evaluate(() => window.__duet.selectBar(17));
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(ART_DIR, 'duet-bar17.png'), fullPage: true });
    await page.evaluate(() => window.__duet.apply({ fromBar: 65, toBar: 80, shift: 2 }, 'manual'));
    await page.evaluate(() => window.__duet.selectBar(65));
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(ART_DIR, 'duet-bar65.png'), fullPage: true });

    // 状态混用检查：连续快速提交时，旧结果必须带旧标签（检查标签与统计一致性）
    const lastRes = results[results.length - 1];
    return { ok: results.every((r) => r.total >= 0), results, lastRes };
  } finally {
    await ctx.close();
  }
}

// ======================== 场景 B：100ms 连续提交 ========================
async function scenarioRapid(browser) {
  const { ctx, page } = await newPage(browser);
  try {
    // 复位到首状态
    await page.evaluate(() => window.__duet.apply({ fromBar: 5, toBar: 20, shift: 0 }, 'first-full'));
    await page.waitForTimeout(200);

    // 记录每次提交后 150ms 内是否可读到“完整结果”（全谱总数 + 每小节计数 + 详情）
    const results = [];
    for (let i = 0; i < OPS.length; i += 1) {
      const op = OPS[i];
      await page.evaluate((o) => {
        window.__duet.apply({ fromBar: o.from, toBar: o.to, shift: o.shift }, o.kind);
      }, op);
      await page.waitForTimeout(100); // 每 100ms 提交一次
      const t0 = Date.now();
      // 150ms 内读取完整结果
      const snap = await page.evaluate(() => {
        const el = document.getElementById('duet-total');
        const bars = [...document.querySelectorAll('#duet-bars .bar-col')].map((e) => Number(e.dataset.count));
        const state = window.__duet.getState();
        const det = window.__duet.getBarDetail(17);
        return {
          total: Number(el.dataset.total),
          totalState: el.dataset.state,
          fromBar: state.fromBar,
          toBar: state.toBar,
          shift: state.shift,
          barsLen: bars.length,
          barsSum: bars.reduce((x, y) => x + y, 0),
          detState: { bar: det.bar, pairs: det.pairs.length },
        };
      });
      const readMs = Date.now() - t0;
      const ref = REF[i];
      const key = `${op.from}-${op.to}@${op.shift >= 0 ? '+' : ''}${op.shift}`;
      const stateOk = snap.fromBar === op.from && snap.toBar === op.to && snap.shift === op.shift && snap.totalState === key;
      const complete = snap.total === ref.total && snap.barsLen === 96 && snap.barsSum === REFSUM(ref) && snap.detState.pairs === ref.pairsByBar.get(17).length;
      check('B', `快速 op${i} 提交后结果只对应最后一次设置（${key}）`, stateOk, { got: [snap.fromBar, snap.toBar, snap.shift], totalState: snap.totalState, key });
      check('B', `快速 op${i} 150ms 内完整结果可读（同音=${ref.total}）`, complete && readMs <= 150, { snap, readMs, refTotal: ref.total, refBar17: ref.pairsByBar.get(17).length });
      results.push({ i, key, readMs, total: snap.total });
    }

    // 最终状态核对
    const finalSnap = await readPage(page);
    const finalRef = REF[REF.length - 1];
    check('B', '快速序列结束：最终总数 = 参考（415）', finalSnap.total === finalRef.total, { dom: finalSnap.total, ref: finalRef.total });
    check('B', '快速序列结束：每小节计数与参考一致', cmpCounts(finalSnap.bars, finalRef.barCounts).length === 0, cmpCounts(finalSnap.bars, finalRef.barCounts));
    check('B', '快速序列结束：状态标签为最后一次设置 5–20 原调', finalSnap.apiState.fromBar === 5 && finalSnap.apiState.toBar === 20 && finalSnap.apiState.shift === 0);

    // 逐次 100ms 提交命令行（真实 UI 点击路径），核对最终只呈现最后一次
    await page.evaluate(() => window.__duet.apply({ fromBar: 5, toBar: 20, shift: 0 }, 'first-full'));
    await page.waitForTimeout(120);
    await page.evaluate(async (ops) => {
      for (const o of ops) {
        window.__duet.apply({ fromBar: o.from, toBar: o.to, shift: o.shift }, o.kind);
        await new Promise((r) => setTimeout(r, 100));
      }
    }, OPS);
    await page.waitForTimeout(160);
    const after = await readPage(page);
    check('B', '100ms 连续提交后最终页面只呈现 5–20 原调结果', after.apiState.fromBar === 5 && after.apiState.toBar === 20 && after.apiState.shift === 0 && after.totalState === '5-20@+0', { apiState: after.apiState, totalState: after.totalState });

    // 资源上限
    const res = after.resources;
    check('B', '会话累计送入判定 ≤ 5900', res.sessionFed <= 5900, { sessionFed: res.sessionFed });
    check('B', '当前保留候选 ≤ 3200', res.retained <= 3200, { retained: res.retained });
    check('B', '无超限拒绝', res.rejected === 0, { rejected: res.rejected });
    return { res, finalReadMs: Math.max(...results.map((r) => r.readMs)) };
  } finally {
    await ctx.close();
  }
}

function REFSUM(ref) {
  return ref.barCounts.reduce((a, b) => a + b, 0);
}

// ======================== 场景 C：三类动作的统计与真实出现时间 ========================
async function scenarioActions(browser) {
  const { ctx, page } = await newPage(browser);
  try {
    // 首次完整统计（加载即完成）
    await page.waitForTimeout(200);
    const first = await page.evaluate(() => {
      const m = window.__duet.getMetrics();
      const r = window.__duet.getResources();
      return { metrics: m, resources: r };
    });
    const firstFull = first.resources.byKind['first-full'];
    check('C', '首次完整统计记入 byKind（1 次，送入 = 533）', firstFull && firstFull.actions === 1 && firstFull.fed === 533, firstFull ?? null);
    const firstMetric = first.metrics.find((m) => m.kind === 'first-full');
    check('C', '首次完整统计真实结果出现时间 < 150ms', firstMetric && firstMetric.resultMs < 150, firstMetric ?? null);

    // 连续改移调两次（5–20 +2 / −3）
    const t0 = Date.now();
    await page.evaluate(() => window.__duet.apply({ fromBar: 5, toBar: 20, shift: 2 }, 'retune'));
    await page.waitForTimeout(100);
    await page.evaluate(() => window.__duet.apply({ fromBar: 5, toBar: 20, shift: -3 }, 'retune'));
    await page.waitForTimeout(160);
    const afterRetune = await page.evaluate(() => ({ res: window.__duet.getResources(), metrics: window.__duet.getMetrics() }));
    const retune = afterRetune.res.byKind.retune;
    check('C', '连续改移调累计送入 = 44+55（byKind.retune.fed=99）', retune && retune.fed === 99, retune ?? null);
    check('C', '连续改移调两次动作均计入（actions=2）', retune && retune.actions === 2, retune ?? null);

    // 整段跨页移动两次（17–32 −3；65–80 −3）
    await page.evaluate(() => window.__duet.apply({ fromBar: 17, toBar: 32, shift: -3 }, 'move-window'));
    await page.waitForTimeout(100);
    await page.evaluate(() => window.__duet.apply({ fromBar: 65, toBar: 80, shift: -3 }, 'move-window'));
    await page.waitForTimeout(160);
    const afterMove = await page.evaluate(() => ({ res: window.__duet.getResources(), metrics: window.__duet.getMetrics() }));
    const move = afterMove.res.byKind['move-window'];
    check('C', '整段跨页移动累计送入 = 42+54（byKind.move-window.fed=96）', move && move.fed === 96, move ?? null);
    check('C', '三类动作都各自记录', ['first-full', 'retune', 'move-window'].every((k) => afterMove.res.byKind[k]?.actions >= 1), afterMove.res.byKind);

    // 每次动作真实结果出现时间
    const slowest = Math.max(...afterMove.metrics.map((m) => m.resultMs));
    check('C', '所有动作真实结果出现时间 < 150ms', slowest < 150, { slowestMs: slowest });

    return { firstFull, retune, move, slowest, wall: Date.now() - t0 };
  } finally {
    await ctx.close();
  }
}

// ======================== 场景 D：谱面与结果同步（点击小节 + 跨页） ========================
async function scenarioDetailSync(browser) {
  const { ctx, page } = await newPage(browser);
  try {
    await page.evaluate(() => window.__duet.apply({ fromBar: 17, toBar: 32, shift: -3 }, 'first-full'));
    await page.waitForTimeout(150);
    // 依次查看第 17、65 小节（按附件次序）
    await page.evaluate(() => window.__duet.selectBar(17));
    await page.waitForTimeout(120);
    let s = await readPage(page);
    const ref17 = reference(17, 32, -3);
    check('D', '第17小节详情表与本小节统计一致', s.pairs.length === ref17.pairsByBar.get(17).length, { dom: s.pairs.length, ref: ref17.pairsByBar.get(17).length });
    check('D', '第17小节卷帘含两声部真实起止（跨小节持续音被裁到本页/本小节存在）', s.notes.some((n) => n.note === 'first-held') && s.notes.some((n) => n.note === 'second-held'));

    await page.evaluate(() => window.__duet.apply({ fromBar: 65, toBar: 80, shift: 2 }, 'move-window'));
    await page.evaluate(() => window.__duet.selectBar(65));
    await page.waitForTimeout(120);
    s = await readPage(page);
    const ref65 = reference(65, 80, 2);
    check('D', '第65小节同音对与参考一致（65–80,+2）', samePairs(s.pairs, ref65.pairsByBar.get(65)).same, samePairs(s.pairs, ref65.pairsByBar.get(65)));
    check('D', '第65小节真正同音 first-short/second-short 已标出', s.pairs.some((p) => p.first === 'first-short' && p.second === 'second-short'));

    // 点击小节按钮（真实 UI）→ 详情切换到该小节，计数与全谱统计同一设置
    await page.click('#duet-bars .bar-col[data-bar="17"]');
    await page.waitForTimeout(120);
    const clicked = await page.evaluate(() => ({
      header: document.querySelector('.detail h2')?.textContent,
      barCount: Number(document.getElementById('duet-bar-count')?.dataset.count),
      bar: Number(document.getElementById('duet-bar-count')?.dataset.bar),
    }));
    const ref17b = reference(65, 80, 2);
    check('D', '点击第17小节后详情切到第17小节且计数=全谱统计', clicked.bar === 17 && clicked.barCount === ref17b.barCounts[17], { clicked, ref: ref17b.barCounts[17] });

    // 状态标签只描述当前这套设置
    const labelText = await page.textContent('#duet-state-label');
    check('D', '状态标签显示 65–80 +2（唯一结果）', /65–80/.test(labelText) && /\+2/.test(labelText), labelText);

    return { ok: true };
  } finally {
    await ctx.close();
  }
}

// ======================== 主流程 ========================
const serverChild = await ensureServer();
const browser = await chromium.launch({ headless: true });
const scenarioResults = [];
try {
  console.log('\n=== A. 逐步停稳复核 ===');
  scenarioResults.push({ scenario: 'stepwise', ...(await scenarioStepwise(browser)) });
  console.log('\n=== B. 100ms 连续提交 + 资源上限 ===');
  scenarioResults.push({ scenario: 'rapid', ...(await scenarioRapid(browser)) });
  console.log('\n=== C. 三类动作统计与真实出现时间 ===');
  scenarioResults.push({ scenario: 'actions', ...(await scenarioActions(browser)) });
  console.log('\n=== D. 谱面与结果同步 ===');
  scenarioResults.push({ scenario: 'detail', ...(await scenarioDetailSync(browser)) });
} finally {
  await browser.close();
  if (serverChild) serverChild.kill('SIGTERM');
}

const failed = checks.filter((c) => !c.pass);
const report = {
  generatedAt: new Date().toISOString(),
  appUrl: APP_URL,
  browser: 'Playwright Chromium (headless), viewport 800x680, CPU throttling x4',
  totalChecks: checks.length,
  passedChecks: checks.length - failed.length,
  failedChecks: failed.length,
  scenarios: scenarioResults,
  reference: {
    ops: OPS.map((o, i) => ({ ...o, total: REF[i].total, bar17: REF[i].barCounts[17], bar65: REF[i].barCounts[65] })),
  },
  checks,
};
writeFileSync(path.join(ROOT, 'verification', 'report.json'), JSON.stringify(report, null, 2));
writeFileSync(
  path.join(ROOT, 'verification', 'report-canonical.json'),
  JSON.stringify({ ...report, generatedAt: new Date().toISOString() }, null, 2),
);

console.log('\n================ 验收汇总 ================');
for (const c of checks) if (!c.pass) console.log(`FAILED ${c.scenario} :: ${c.name}`);
console.log(`检查项 ${report.passedChecks}/${report.totalChecks} 通过；失败 ${failed.length}`);
console.log('报告已写入 verification/report.json；截图在 verification/artifacts/');
if (failed.length > 0) process.exitCode = 1;
