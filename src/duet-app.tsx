import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import {
  DuetEngine,
  MAX_RETAINED,
  MAX_SESSION_FED,
  TICKS_PER_BAR,
  type ActionMetric,
  type BarDetail,
  type DuetData,
  type PageSegment,
  type RangeShift,
  type UnisonPair,
} from './duet';
import './duet.css';

type Preset = { label: string; from: number; to: number; shift: number; kind: string };

/** 题面给定的连续操作序列（同一条操作同时改范围与移调时视为一次选择）。 */
const PRESETS: Preset[] = [
  { label: '5–20 · 原调', from: 5, to: 20, shift: 0, kind: 'first-full' },
  { label: '5–20 · +2', from: 5, to: 20, shift: 2, kind: 'retune' },
  { label: '5–20 · −3', from: 5, to: 20, shift: -3, kind: 'retune' },
  { label: '17–32 · −3', from: 17, to: 32, shift: -3, kind: 'move-window' },
  { label: '65–80 · −3', from: 65, to: 80, shift: -3, kind: 'move-window' },
  { label: '65–80 · +2', from: 65, to: 80, shift: 2, kind: 'retune' },
  { label: '5–20 · +2', from: 5, to: 20, shift: 2, kind: 'move-window' },
  { label: '17–32 · +2', from: 17, to: 32, shift: 2, kind: 'move-window' },
  { label: '5–20 · 原调', from: 5, to: 20, shift: 0, kind: 'move-window' },
];

const KINDS: Record<string, string> = {
  'first-full': '首次完整统计',
  retune: '连续改移调',
  'move-window': '整段跨页移动',
  manual: '手动查看',
};

const PITCH_MIN = 40;
const PITCH_MAX = 88;
const ROW_H = 7;
const ROLL_W = 760;
const X0 = 38;

function fmtPitch(p: number): string {
  const name = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'][((p % 12) + 12) % 12];
  return `${name}${Math.floor(p / 12) - 1}`;
}

function stateKeyOf(s: RangeShift): string {
  return `${s.fromBar}-${s.toBar}@${s.shift >= 0 ? '+' : ''}${s.shift}`;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, Math.round(v)));
}

/** 16 小节页内的钢琴卷帘：一声部在上、二声部在下；音块为真实起止（跨页音裁到本页）。 */
function PageRoll({
  detail,
  onPickPair,
  selectedPair,
}: {
  detail: BarDetail;
  onPickPair: (p: UnisonPair | null) => void;
  selectedPair: UnisonPair | null;
}) {
  const spanTicks = detail.pageEndTick - detail.pageStartTick;
  const sx = (tick: number) => X0 + ((tick - detail.pageStartTick) / spanTicks) * (ROLL_W - X0 - 6);

  let lo = Infinity;
  let hi = -Infinity;
  for (const n of [...detail.first, ...detail.second]) {
    lo = Math.min(lo, n.pitch);
    hi = Math.max(hi, n.pitch);
  }
  if (!Number.isFinite(lo)) {
    lo = 55;
    hi = 75;
  }
  lo = Math.max(0, lo - 1);
  hi = Math.min(127, hi + 1);
  const rowH = Math.max(3, Math.min(7, 150 / Math.max(1, hi - lo + 1)));
  const top = 6;
  const bottom = top + (hi - lo + 1) * rowH;
  const height = bottom + 12;
  const pitchTop = (p: number) => top + (hi - p) * rowH;

  const grid: React.ReactNode[] = [];
  for (let p = Math.ceil(lo / 12) * 12; p <= hi; p += 12) {
    grid.push(<line key={`g${p}`} x1={X0} x2={ROLL_W - 6} y1={pitchTop(p)} y2={pitchTop(p)} className="roll-grid" />);
    grid.push(
      <text key={`t${p}`} x={4} y={pitchTop(p) + 3} className="roll-lab">
        {fmtPitch(p)}
      </text>,
    );
  }

  const barLines: React.ReactNode[] = [];
  for (let b = detail.pageFrom; b <= detail.pageTo; b += 1) {
    const x = sx((b - 1) * TICKS_PER_BAR);
    barLines.push(
      <line key={`b${b}`} x1={x} x2={x} y1={top - 2} y2={bottom + 6} className={b === detail.bar ? 'roll-bar cur' : 'roll-bar'} />,
    );
  }
  // 小节号：每 2 小节标一次，避免 16 格挤在一起。
  for (let b = detail.pageFrom; b <= detail.pageTo; b += 2) {
    const x = sx((b - 1) * TICKS_PER_BAR);
    barLines.push(
      <text key={`bn${b}`} x={x + 2} y={bottom + 10} className={detail.bar >= b && detail.bar < b + 2 ? 'roll-bnum cur' : 'roll-bnum'}>
        {b}
      </text>,
    );
  }

  const pairFirst = new Set(detail.pairs.map((p) => p.firstId));
  const pairSecond = new Set(detail.pairs.map((p) => p.secondId));

  const block = (voice: 'first' | 'second', n: PageSegment) => {
    const isPair = voice === 'first' ? pairFirst.has(n.noteId) : pairSecond.has(n.noteId);
    const selected = selectedPair
      ? voice === 'first'
        ? selectedPair.firstId === n.noteId
        : selectedPair.secondId === n.noteId
      : false;
    const x = sx(n.start);
    const w = Math.max(2, sx(n.end) - x - 0.5);
    const h = Math.max(2.5, rowH * 0.72);
    const y = pitchTop(n.pitch) - h / 2 + (voice === 'first' ? -rowH * 0.16 : rowH * 0.16);
    const cls = [
      'roll-note',
      voice,
      isPair ? 'pair' : '',
      selected ? 'sel' : '',
      n.start > n.fullStart ? 'clip-start' : '',
      n.end < n.fullEnd ? 'clip-end' : '',
      n.transposed ? 'tr' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const clipped = n.start > n.fullStart || n.end < n.fullEnd;
    return (
      <g
        key={voice + n.noteId}
        className={cls}
        data-voice={voice}
        data-note={n.noteId}
        data-pitch={n.pitch}
        data-start={n.start}
        data-end={n.end}
        data-full-start={n.fullStart}
        data-full-end={n.fullEnd}
      >
        <rect x={x} y={y} width={w} height={h} rx={1} />
        <title>
          {`${n.noteId} · ${voice === 'first' ? '第一声部' : '第二声部'} · 音高 ${fmtPitch(n.pitch)}(${n.pitch}) · 本页 ${n.start}–${n.end}` +
            (clipped ? ` · 原音 ${n.fullStart}–${n.fullEnd}` : '') +
            (n.transposed ? ' · 已移调' : '')}
        </title>
      </g>
    );
  };

  return (
    <svg
      className="page-roll"
      viewBox={`0 0 ${ROLL_W} ${height}`}
      role="img"
      aria-label={`第 ${detail.pageFrom}–${detail.pageTo} 小节两声部实际起止与音高`}
      onClick={() => onPickPair(null)}
    >
      <rect x={0} y={0} width={ROLL_W} height={height} className="roll-bg" />
      {grid}
      {barLines}
      {detail.first.map((n) => block('first', n))}
      {detail.second.map((n) => block('second', n))}
    </svg>
  );
}

function App() {
  const [data, setData] = useState<DuetData | null>(null);
  const [error, setError] = useState('');
  const [fromBar, setFromBar] = useState(5);
  const [toBar, setToBar] = useState(20);
  const [shift, setShift] = useState(0);
  const [selBar, setSelBar] = useState(17);
  const [selectedPair, setSelectedPair] = useState<UnisonPair | null>(null);
  const [tick, setTick] = useState(0);
  const [activeKind, setActiveKind] = useState('first-full');
  const [lastMetric, setLastMetric] = useState<ActionMetric | null>(null);
  const [timing, setTiming] = useState<{ apply: number; render: number; total: number } | null>(null);
  const engineRef = useRef<DuetEngine | null>(null);
  const [engine, setEngine] = useState<DuetEngine | null>(null);

  // 加载随题试唱谱（两份完整声部）。
  useEffect(() => {
    let live = true;
    fetch(import.meta.env.BASE_URL + 'voices/duet-rehearsal.json')
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((d: DuetData) => {
        if (!live) return;
        const eng = new DuetEngine(d);
        engineRef.current = eng;
        eng.apply({ fromBar: 5, toBar: 20, shift: 0 }, 'first-full');
        setData(d);
        setEngine(eng);
        setTick((t) => t + 1);
      })
      .catch((e) => live && setError(e instanceof Error ? e.message : '试唱谱不可用'));
    return () => {
      live = false;
    };
  }, []);

  /** 提交一组范围/移调；测量从提交到结果可读的真实时间。 */
  const apply = (next: { fromBar: number; toBar: number; shift: number; kind: string }) => {
    const eng = engineRef.current;
    if (!eng) return;
    const t0 = performance.now();
    const metric = eng.apply({ fromBar: next.fromBar, toBar: next.toBar, shift: next.shift }, next.kind);
    const s = eng.getState();
    const applyMs = performance.now() - t0;
    flushSync(() => {
      setFromBar(s.fromBar);
      setToBar(s.toBar);
      setShift(s.shift);
      setActiveKind(next.kind);
      setLastMetric(metric);
      setSelectedPair(null);
      setTick((t) => t + 1);
      setTiming({ apply: applyMs, render: 0, total: 0 });
    });
    const total = performance.now() - t0;
    const renderedAt = performance.now();
    setTiming({ apply: applyMs, render: total - applyMs, total });
    (window as unknown as { __duetLastRender?: number }).__duetLastRender = renderedAt;
  };

  const detail = useMemo(() => {
    void tick;
    return engine ? engine.getBarDetail(selBar) : null;
  }, [engine, selBar, tick]);
  const barCounts = useMemo(() => {
    void tick;
    return engine ? engine.getBarCounts() : [];
  }, [engine, tick]);
  const total = useMemo(() => {
    void tick;
    return engine ? engine.getTotalPairs() : 0;
  }, [engine, tick]);
  const resources = useMemo(() => {
    void tick;
    return engine ? engine.getResources() : null;
  }, [engine, tick]);
  const maxBarCount = useMemo(() => Math.max(1, ...barCounts.map((c) => c.count)), [barCounts]);

  const stateKey = stateKeyOf({ fromBar, toBar, shift });

  // 每次提交后记录真实呈现时刻（供验收脚本读取“结果出现的时间”）。
  useLayoutEffect(() => {
    if (!engine) return;
    const el = document.getElementById('duet-total');
    const now = performance.now();
    if (el) el.dataset.renderedAt = String(now);
    (window as unknown as { __duetLastRender?: number }).__duetLastRender = now;
  });

  // 暴露验收 API（与页面共用同一个引擎与同一套设置）。
  useEffect(() => {
    if (!engine) return;
    const api = {
      apply: (r: RangeShift, kind = 'manual') => {
        const eng = engineRef.current!;
        const m = eng.apply(r, kind);
        const s = eng.getState();
        flushSync(() => {
          setFromBar(s.fromBar);
          setToBar(s.toBar);
          setShift(s.shift);
          setActiveKind(kind);
          setLastMetric(m);
          setSelectedPair(null);
          setTick((t) => t + 1);
        });
        (window as unknown as { __duetLastRender?: number }).__duetLastRender = performance.now();
        return m;
      },
      getState: () => engine.getState(),
      getBarCounts: () => engine.getBarCounts(),
      getTotal: () => engine.getTotalPairs(),
      getBarDetail: (b: number) => engine.getBarDetail(b),
      getResources: () => engine.getResources(),
      getMetrics: () => engine.getMetrics(),
      selectBar: (b: number) => {
        flushSync(() => setSelBar(clamp(b, 1, 96)));
        (window as unknown as { __duetLastRender?: number }).__duetLastRender = performance.now();
      },
    };
    (window as unknown as { __duet?: typeof api }).__duet = api;
    return () => {
      delete (window as unknown as { __duet?: typeof api }).__duet;
    };
  }, [engine]);

  if (!engine || !detail || !data) {
    return (
      <main className="duet-app" data-ready="">
        <h1>双声部同音复核</h1>
        <p role="status">{error || '正在读取试唱谱…'}</p>
      </main>
    );
  }

  const nonZero = barCounts.filter((c) => c.count > 0);
  const pageCountMax = Math.max(1, ...detail.pageCounts.map((c) => c.count));

  return (
    <main className="duet-app" data-ready="1" data-state={stateKey}>
      <header className="duet-head">
        <h1>双声部同音复核</h1>
        <p className="duet-sub">96 小节 · 每小节 16 时间格 · 以绝对音高与真实重叠判定同音</p>
      </header>

      <section className="controls" aria-label="范围与移调">
        <label>
          第二声部范围
          <input
            id="duet-from"
            type="number"
            min={1}
            max={96}
            value={fromBar}
            onChange={(e) => setFromBar(clamp(Number(e.target.value), 1, 96))}
          />
          –
          <input
            id="duet-to"
            type="number"
            min={1}
            max={96}
            value={toBar}
            onChange={(e) => setToBar(clamp(Number(e.target.value), 1, 96))}
          />
        </label>
        <label>
          移调
          <input
            id="duet-shift"
            type="range"
            min={-12}
            max={12}
            step={1}
            value={shift}
            onChange={(e) => setShift(Number(e.target.value))}
          />
          <output id="duet-shift-value" data-shift={shift}>
            {shift >= 0 ? '+' : ''}
            {shift} 半音
          </output>
        </label>
        <button id="duet-apply" type="button" onClick={() => apply({ fromBar, toBar, shift, kind: 'manual' })}>
          应用设置
        </button>
      </section>

      <section className="presets" aria-label="连续操作">
        <span className="presets-lab">连续操作：</span>
        {PRESETS.map((p, i) => (
          <button
            key={i}
            type="button"
            className={stateKey === stateKeyOf({ fromBar: p.from, toBar: p.to, shift: p.shift }) ? 'preset on' : 'preset'}
            onClick={() => apply({ fromBar: p.from, toBar: p.to, shift: p.shift, kind: p.kind })}
            data-op={i}
          >
            {p.label}
          </button>
        ))}
      </section>

      {/* 唯一一套供浏览的结果 —— 状态标签必须与谱面/统计同源 */}
      <section className="result-state" data-state={stateKey} data-kind={activeKind}>
        <strong>当前结果</strong>
        <span id="duet-state-label" data-from={fromBar} data-to={toBar} data-shift={shift}>
          第二声部 {fromBar}–{toBar} 小节 {shift >= 0 ? '+' : ''}
          {shift} 半音 · {KINDS[activeKind] ?? activeKind}
        </span>
        <span id="duet-total" data-total={total} data-state={stateKey}>
          全谱同音对 <b>{total}</b> 对
        </span>
        {lastMetric && (
          <span className="metric" id="duet-last" data-fed={lastMetric.fed} data-reused={lastMetric.reused} data-ms={lastMetric.resultMs}>
            本次新送入 {lastMetric.fed} 对 · 复用 {lastMetric.reused} 对 · {lastMetric.resultMs.toFixed(2)} ms
          </span>
        )}
        {timing && (
          <span
            className="metric"
            id="duet-timing"
            data-apply={timing.apply.toFixed(2)}
            data-render={timing.render.toFixed(2)}
            data-total={timing.total.toFixed(2)}
          >
            提交 → 可核对 {timing.total.toFixed(2)} ms
          </span>
        )}
      </section>

      <section className="stats" aria-label="全谱按小节统计">
        <h2>全谱按小节统计（发生在本小节的音对数）</h2>
        <p className="stats-sum">
          {nonZero.length} 个小节有同音，共 {total} 对（跨小节的同一对在每个有重叠的小节各计一次）
        </p>
        <div className="barchart" id="duet-bars" data-total={total}>
          {barCounts.map((c) => (
            <button
              key={c.bar}
              type="button"
              className={
                'bar-col' + (c.bar === selBar ? ' cur' : '') + (c.count === 0 ? ' zero' : '') + (c.bar >= fromBar && c.bar <= toBar ? ' inrange' : '')
              }
              data-bar={c.bar}
              data-count={c.count}
              title={`第 ${c.bar} 小节：${c.count} 对`}
              onClick={() => {
                flushSync(() => {
                  setSelBar(c.bar);
                  setSelectedPair(null);
                });
              }}
            >
              <i style={{ height: `${(c.count / maxBarCount) * 40}px` }} />
              {c.bar === selBar && <span className="bar-cur-count">{c.count}</span>}
            </button>
          ))}
        </div>
      </section>

      <section className="detail" aria-label={`第 ${detail.bar} 小节详情`}>
        <h2>
          第 {detail.bar} 小节 · 本页 {detail.pageFrom}–{detail.pageTo}
          <span className="detail-badge" id="duet-bar-count" data-bar={detail.bar} data-count={detail.barCount}>
            本小节 {detail.barCount} 对
          </span>
          <span className="page-nav">
            <button
              type="button"
              className="pnav"
              disabled={detail.pageFrom <= 1}
              onClick={() => {
                flushSync(() => {
                  setSelBar(Math.max(1, detail.pageFrom - 16));
                  setSelectedPair(null);
                });
              }}
            >
              ← 上一页
            </button>
            <button
              type="button"
              className="pnav"
              disabled={detail.pageTo >= 96}
              onClick={() => {
                flushSync(() => {
                  setSelBar(Math.min(96, detail.pageTo + 1));
                  setSelectedPair(null);
                });
              }}
            >
              下一页 →
            </button>
          </span>
        </h2>
        <div className="page-tabs">
          {detail.pageCounts.map((c) => (
            <button
              key={c.bar}
              type="button"
              className={c.bar === selBar ? 'ptab on' : 'ptab'}
              data-bar={c.bar}
              data-count={c.count}
              onClick={() => {
                flushSync(() => {
                  setSelBar(c.bar);
                  setSelectedPair(null);
                });
              }}
            >
              {c.bar}
              <i style={{ opacity: 0.25 + 0.75 * (c.count / pageCountMax) }}>{c.count}</i>
            </button>
          ))}
        </div>
        <div className="roll-head">
          <span className="roll-voice-tag first">▲ 第一声部</span>
          <span className="roll-voice-tag second">▼ 第二声部（移调后）</span>
          <span className="roll-scale">纵向为实际音高，横向为 16 小节页内时间格</span>
        </div>
        <PageRoll detail={detail} onPickPair={setSelectedPair} selectedPair={selectedPair} />
        <div className="legend">
          <span className="lg first">第一声部</span>
          <span className="lg second">第二声部</span>
          <span className="lg tr">已移调</span>
          <span className="lg pair">本小节同音</span>
          <span className="lg clip">跨页部分（仅显示本页）</span>
        </div>

        <h3>本小节同音对（{detail.pairs.length}）</h3>
        {detail.pairs.length === 0 ? (
          <p className="empty">本小节没有实际同时发声的同音。</p>
        ) : (
          <table className="pairs" id="duet-pairs">
            <thead>
              <tr>
                <th>第一声部编号</th>
                <th>第二声部编号</th>
                <th>实际音高</th>
                <th>实际重叠起止（时间格）</th>
              </tr>
            </thead>
            <tbody>
              {detail.pairs.map((p, i) => (
                <tr
                  key={`${p.firstId}-${p.secondId}-${i}`}
                  data-first={p.firstId}
                  data-second={p.secondId}
                  data-pitch={p.pitch}
                  data-start={p.overlapStart}
                  data-end={p.overlapEnd}
                  className={selectedPair && selectedPair.firstId === p.firstId && selectedPair.secondId === p.secondId ? 'on' : ''}
                  onClick={() => setSelectedPair(p)}
                >
                  <td>{p.firstId}</td>
                  <td>{p.secondId}</td>
                  <td>
                    {fmtPitch(p.pitch)}（{p.pitch}）
                  </td>
                  <td>
                    {p.overlapStart}–{p.overlapEnd}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="resources" aria-label="资源与时限">
        <h2>资源与时限</h2>
        <dl>
          <dt>会话累计送入判定</dt>
          <dd id="duet-fed" data-value={resources?.sessionFed ?? 0} data-limit={MAX_SESSION_FED}>
            {resources?.sessionFed ?? 0} / {MAX_SESSION_FED}
          </dd>
          <dt>当前保留候选</dt>
          <dd id="duet-retained" data-value={resources?.retained ?? 0} data-limit={MAX_RETAINED}>
            {resources?.retained ?? 0} / {MAX_RETAINED}
          </dd>
          <dt>复用（未重新送入）</dt>
          <dd id="duet-reused">{resources?.reused ?? 0}</dd>
          <dt>超限拒绝</dt>
          <dd id="duet-rejected" data-value={resources?.rejected ?? 0}>
            {resources?.rejected ?? 0}
          </dd>
        </dl>
        <h3>三类动作统计</h3>
        <table className="kind-table" id="duet-kinds">
          <thead>
            <tr>
              <th>动作</th>
              <th>次数</th>
              <th>送入候选</th>
              <th>复用</th>
            </tr>
          </thead>
          <tbody>
            {Object.entries(resources?.byKind ?? {}).map(([k, v]) => (
              <tr key={k} data-kind={k} data-actions={v.actions} data-fed={v.fed} data-reused={v.reused}>
                <td>{KINDS[k] ?? k}</td>
                <td>{v.actions}</td>
                <td>{v.fed}</td>
                <td>{v.reused}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="hint">
          判定缓存按“第一声部编号 + 第二声部编号”去重：改移调只改变被移调音的实际音高，配对关系不变的候选直接复用结论，不重复送入；重复处理不会重复计数。
        </p>
      </section>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
