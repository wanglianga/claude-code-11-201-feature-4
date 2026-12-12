/**
 * 双声部同音复核引擎。
 *
 * 语义（对应题面）：
 *  - 每条音符记录是一个独立持续音：start/end 为从第一小节起数的整数时间格（左含右不含），
 *    pitch 为绝对半音编号。两个声部“同音”要求绝对音高相等，且时间上真实重叠
 *    （max(start) < min(end)）至少一个时间格。恰好相接（前音 end == 后音 start）不算。
 *  - 第二声部可以选一段连续小节与 −12..+12 的半音移调：只有“起音落在所选小节范围内”
 *    的第二声部音符整音移调（持续到范围之外的尾音同样移调）；其余音符保持原音高。
 *  - 整谱按小节报告“发生在本小节的音对数”：一对同音若跨小节持续，
 *    在每个有实际重叠的小节各计一次。
 *
 * 资源语义（对应题面预算）：
 *  - 每个送入“起止时间重叠判定”的跨声部候选音对计入会话累计（上限 5900，提前处理/重复
 *    送入都计）。引擎以“候选对 ⇒ 结论”的判定缓存去重：同一对音只有第一次送入判定，
 *    后续状态只改移调量、不改变配对关系时直接复用缓存结论，不再送入。
 *  - 为后续操作保留的候选池最多 3200 对（保留缓存本身；重复保存照计——缓存以 key 去重，
 *    不会重复保存同一对）。
 *
 * 所有计数与时间都在浏览器内记录，供验收脚本独立核对。
 */

export type VoiceId = 'first' | 'second';

export interface Note {
  id: string;
  start: number;
  end: number;
  pitch: number;
}

export interface RangeShift {
  fromBar: number;
  toBar: number;
  shift: number;
}

export interface UnisonPair {
  firstId: string;
  secondId: string;
  pitch: number;
  /** 实际重叠起止（时间格，左含右不含）。 */
  overlapStart: number;
  overlapEnd: number;
  /** 第二声部该音在当前设置下的实际音高。 */
  secondPitch: number;
}

export interface BarCount {
  bar: number;
  count: number;
}

export interface PageSegment {
  voice: VoiceId;
  noteId: string;
  /** 被裁到本页 [pageStartTick, pageEndTick) 的实际发声起止。 */
  start: number;
  end: number;
  /** 整音原始起止（用于标注是否为跨页延续）。 */
  fullStart: number;
  fullEnd: number;
  pitch: number;
  /** 是否在本页内起音。 */
  startsOnPage: boolean;
  /** 是否延续到本页之外。 */
  continuesAfterPage: boolean;
  transposed: boolean;
}

export interface BarDetail {
  bar: number;
  pageFrom: number;
  pageTo: number;
  pageStartTick: number;
  pageEndTick: number;
  /** 本页内两声部真实的起止位置与音高（跨页持续音只保留本页内的部分）。 */
  first: PageSegment[];
  second: PageSegment[];
  /** 本小节发生的每对同音（跨小节的同一对在本小节有实际重叠才在此）。 */
  pairs: UnisonPair[];
  /** 本小节按小节统计的音对数（= pairs.length）。 */
  barCount: number;
  /** 本页 16 小节各自的音对数。 */
  pageCounts: BarCount[];
  allPairTotal: number;
}

export interface ActionMetric {
  kind: string;
  /** 送入判定的候选对数（本次动作）。 */
  fed: number;
  /** 复用已有结论（未重新送入）。 */
  reused: number;
  /** 本动作产生的实际同音对数。 */
  pairs: number;
  /** 从提交到结果可被读取的毫秒数（真实结果出现的时间）。 */
  resultMs: number;
  stateKey: string;
}

export interface ResourceStats {
  /** 会话内累计送入重叠判定的候选对数（上限 5900）。 */
  sessionFed: number;
  /** 当前保留的候选判定条目（上限 3200）。 */
  retained: number;
  /** 判定缓存命中（复用，未送入）。 */
  reused: number;
  /** 因超限被拒绝送入的候选对数（应为 0）。 */
  rejected: number;
  /** 首次完整统计 / 连续改移调 / 整段跨页移动 三个动作的累计。 */
  byKind: Record<string, { actions: number; fed: number; reused: number }>;
}

export const TICKS_PER_BAR = 16;
export const BAR_COUNT = 96;
export const MAX_SESSION_FED = 5900;
export const MAX_RETAINED = 3200;

export interface DuetData {
  ticksPerBar: number;
  bars: number;
  first: Note[];
  second: Note[];
}

export type UnisonCallback = (metric: ActionMetric) => void;

/** 判定结果：是否真实重叠（缓存值）。 */
const OVERLAP = 1;
const TOUCH_ONLY = 0;

export class DuetEngine {
  readonly first: Note[];
  readonly second: Note[];
  readonly bars: number;
  readonly ticks: number;

  /** 按音高分桶的第一声部音（按 start 升序），加速按音高取候选。 */
  private firstByPitch = new Map<number, Note[]>();
  private firstStartsByPitch = new Map<number, number[]>();
  /** 第一声部最长音长，决定回溯窗口。 */
  private maxFirstLen = 0;

  /** 候选判定缓存：key => OVERLAP | TOUCH_ONLY。 */
  private cache = new Map<string, number>();
  /** 当前每个第二声部音对应的已判定候选集合（用于复算与保留统计）。 */
  private perSecond = new Map<string, { first: Note; overlapping: boolean }[]>();
  private secondById = new Map<string, Note>();

  /** 小节 -> 落在该小节的同音对（全部，不裁窗）。 */
  private barPairs: UnisonPair[][] = [];

  private sessionFed = 0;
  private reused = 0;
  private rejected = 0;
  private byKind: Record<string, { actions: number; fed: number; reused: number }> = {};
  private metrics: ActionMetric[] = [];
  private listeners = new Set<(m: ActionMetric) => void>();

  constructor(data: DuetData) {
    this.first = data.first;
    this.second = data.second;
    this.bars = data.bars ?? BAR_COUNT;
    this.ticks = data.ticksPerBar ?? TICKS_PER_BAR;
    for (const n of this.first) {
      let a = this.firstByPitch.get(n.pitch);
      if (!a) this.firstByPitch.set(n.pitch, (a = []));
      a.push(n);
      this.maxFirstLen = Math.max(this.maxFirstLen, n.end - n.start);
    }
    for (const [p, arr] of this.firstByPitch) {
      arr.sort((x, y) => x.start - y.start || x.end - y.end || (x.id < y.id ? -1 : 1));
      this.firstStartsByPitch.set(p, arr.map((n) => n.start));
    }
    for (const n of this.second) this.secondById.set(n.id, n);
    this.barPairs = Array.from({ length: this.bars + 2 }, () => []);
    this.current = { fromBar: 1, toBar: BAR_COUNT, shift: 0 };
  }

  /** 当前生效的设置；状态标签与谱面/统计都从这一份读取，杜绝混用。 */
  private current: RangeShift;

  /** 当前实际设置（深拷贝）。 */
  getState(): RangeShift & { stateKey: string } {
    return { ...this.current, stateKey: keyOf(this.current) };
  }

  getMetrics(): ActionMetric[] {
    return this.metrics.map((m) => ({ ...m }));
  }

  getResources(): ResourceStats {
    return {
      sessionFed: this.sessionFed,
      retained: this.cache.size,
      reused: this.reused,
      rejected: this.rejected,
      byKind: Object.fromEntries(
        Object.entries(this.byKind).map(([k, v]) => [k, { ...v }]),
      ),
    };
  }

  subscribe(fn: UnisonCallback): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** 第二声部某音在当前设置下的实际音高（起音落在范围内才移调）。 */
  secondPitch(second: Note): number {
    const { fromBar, toBar, shift } = this.current;
    const startBar = Math.floor(second.start / this.ticks) + 1;
    return startBar >= fromBar && startBar <= toBar ? second.pitch + shift : second.pitch;
  }

  /** 第二声部某音在当前设置下是否被移调。 */
  isTransposed(second: Note): boolean {
    const { fromBar, toBar, shift } = this.current;
    if (shift === 0) return false;
    const startBar = Math.floor(second.start / this.ticks) + 1;
    return startBar >= fromBar && startBar <= toBar;
  }

  /**
   * 应用一组设置并重算；返回真实结果出现后的统计。
   * kind 用于验收口径：first-full（首次完整统计）/ retune（连续改移调）/ move-window（整段跨页移动）。
   * 内部同步执行，resultMs 为从入口到结果可读的毫秒数。
   */
  apply(range: RangeShift, kind: string): ActionMetric {
    const t0 = performance.now();
    const next: RangeShift = {
      fromBar: clampBar(range.fromBar, this.bars),
      toBar: clampBar(range.toBar, this.bars),
      shift: Math.max(-12, Math.min(12, Math.round(range.shift))),
    };
    if (next.fromBar > next.toBar) [next.fromBar, next.toBar] = [next.toBar, next.fromBar];
    this.current = next;

    let fed = 0;
    let reusedThis = 0;

    // 1) 对每个第二声部音，按“当前实际音高”取候选第一声部音并判定/复用。
    const perSecond = new Map<string, { first: Note; overlapping: boolean }[]>();
    for (const second of this.second) {
      const pitch = this.secondPitch(second);
      const candidates = this.candidatesFor(second, pitch);
      const judged: { first: Note; overlapping: boolean }[] = [];
      for (const a of candidates) {
        const key = a.id + ' ' + second.id;
        let verdict = this.cache.get(key);
        if (verdict === undefined) {
          if (this.sessionFed >= MAX_SESSION_FED) {
            this.rejected += 1;
            continue;
          }
          verdict = a.start < second.end && second.start < a.end ? OVERLAP : TOUCH_ONLY;
          if (this.cache.size >= MAX_RETAINED) {
            // 保留池已满：不再新增条目（不提前处理、不重复保存），该候选留给下次重算，
            // 本次计入“超限拒绝”，保证“保留 ≤3200 / 送入 ≤5900”两条上限同时成立。
            this.rejected += 1;
            continue;
          }
          this.cache.set(key, verdict);
          this.sessionFed += 1;
          fed += 1;
        } else {
          reusedThis += 1;
        }
        if (verdict === OVERLAP) judged.push({ first: a, overlapping: true });
      }
      perSecond.set(second.id, judged);
    }
    this.perSecond = perSecond;
    this.reused += reusedThis;

    // 2) 按小节汇总（跨小节的同一对在每个有重叠的小节各计一次）。
    const barPairs: UnisonPair[][] = Array.from({ length: this.bars + 2 }, () => []);
    for (const second of this.second) {
      const judged = perSecond.get(second.id);
      if (!judged || judged.length === 0) continue;
      const sp = this.secondPitch(second);
      for (const { first } of judged) {
        const s = Math.max(first.start, second.start);
        const e = Math.min(first.end, second.end);
        const pair: UnisonPair = {
          firstId: first.id,
          secondId: second.id,
          pitch: first.pitch,
          overlapStart: s,
          overlapEnd: e,
          secondPitch: sp,
        };
        const b0 = Math.floor(s / this.ticks) + 1;
        const b1 = Math.floor((e - 1) / this.ticks) + 1;
        for (let b = b0; b <= b1; b += 1) {
          if (b >= 1 && b <= this.bars) barPairs[b].push(pair);
        }
      }
    }
    for (let b = 0; b < barPairs.length; b += 1) {
      barPairs[b].sort(
        (x, y) =>
          x.overlapStart - y.overlapStart ||
          x.overlapEnd - y.overlapEnd ||
          (x.firstId < y.firstId ? -1 : x.firstId > y.firstId ? 1 : 0) ||
          (x.secondId < y.secondId ? -1 : x.secondId > y.secondId ? 1 : 0),
      );
    }
    this.barPairs = barPairs;

    const pairTotal = countPairs(this.barPairs);
    const entry = this.byKind[kind] ?? (this.byKind[kind] = { actions: 0, fed: 0, reused: 0 });
    entry.actions += 1;
    entry.fed += fed;
    entry.reused += reusedThis;

    const metric: ActionMetric = {
      kind,
      fed,
      reused: reusedThis,
      pairs: pairTotal,
      resultMs: round3(performance.now() - t0),
      stateKey: keyOf(this.current),
    };
    this.metrics.push(metric);
    this.listeners.forEach((fn) => fn(metric));
    return metric;
  }

  /** 第二声部音在给定实际音高下可能重叠的第一声部候选（起音窗口回溯）。 */
  private candidatesFor(second: Note, pitch: number): Note[] {
    const arr = this.firstByPitch.get(pitch);
    if (!arr) return [];
    const starts = this.firstStartsByPitch.get(pitch)!;
    // 候选：first.start ∈ [second.start - (maxFirstLen-1), second.end)
    const lo = lowerBound(starts, second.start - (this.maxFirstLen - 1));
    const hi = lowerBound(starts, second.end);
    if (hi <= lo) return [];
    return arr.slice(lo, hi);
  }

  /** 全谱按小节统计（仅含实际同音对数>0 的小节也返回 count=0 的整段）。 */
  getBarCounts(): BarCount[] {
    const out: BarCount[] = [];
    for (let b = 1; b <= this.bars; b += 1) out.push({ bar: b, count: this.barPairs[b].length });
    return out;
  }

  getTotalPairs(): number {
    return countPairs(this.barPairs);
  }

  /**
   * 某小节：画出所属 16 小节“页”内两声部真实的起止位置与音高（跨页持续的音只保留本页内部分），
   * 并列出本小节每对同音的两个编号与实际重叠起止。
   */
  getBarDetail(bar: number): BarDetail {
    const b = clampBar(bar, this.bars);
    const pageFrom = Math.floor((b - 1) / 16) * 16 + 1;
    const pageTo = Math.min(this.bars, pageFrom + 15);
    const pageStartTick = (pageFrom - 1) * this.ticks;
    const pageEndTick = pageTo * this.ticks;

    const withinPage = (n: Note) => n.start < pageEndTick && n.end > pageStartTick;
    const seg = (n: Note, voice: VoiceId): PageSegment => {
      const s = Math.max(n.start, pageStartTick);
      const e = Math.min(n.end, pageEndTick);
      return {
        voice,
        noteId: n.id,
        start: s,
        end: e,
        fullStart: n.start,
        fullEnd: n.end,
        pitch: voice === 'second' ? this.secondPitch(n) : n.pitch,
        startsOnPage: n.start >= pageStartTick && n.start < pageEndTick,
        continuesAfterPage: n.end > pageEndTick,
        transposed: voice === 'second' && this.isTransposed(n),
      };
    };
    const first = this.first.filter(withinPage).map((n) => seg(n, 'first'));
    const second = this.second.filter(withinPage).map((n) => seg(n, 'second'));
    first.sort((x, y) => x.start - y.start || x.end - y.end || cmp(x.noteId, y.noteId));
    second.sort((x, y) => x.start - y.start || x.end - y.end || cmp(x.noteId, y.noteId));

    const pageCounts: BarCount[] = [];
    for (let i = pageFrom; i <= pageTo; i += 1) {
      pageCounts.push({ bar: i, count: this.barPairs[i].length });
    }

    return {
      bar: b,
      pageFrom,
      pageTo,
      pageStartTick,
      pageEndTick,
      first,
      second,
      pairs: this.barPairs[b].map((p) => ({ ...p })),
      barCount: this.barPairs[b].length,
      pageCounts,
      allPairTotal: this.getTotalPairs(),
    };
  }
}

function countPairs(barPairs: UnisonPair[][]): number {
  // 每个 (firstId, secondId, overlapStart) 只对应一对；每小节各计一次在 barPairs 中已展开，
  // 这里统计“唯一同音对”的数量（去重跨小节重复）。
  const seen = new Set<string>();
  for (const arr of barPairs) {
    for (const p of arr) seen.add(p.firstId + ' ' + p.secondId);
  }
  return seen.size;
}

export function keyOf(s: RangeShift): string {
  return `${s.fromBar}-${s.toBar}@${s.shift >= 0 ? '+' : ''}${s.shift}`;
}

export function clampBar(v: number, bars: number): number {
  if (!Number.isFinite(v)) return 1;
  return Math.max(1, Math.min(bars, Math.round(v)));
}

function lowerBound(arr: number[], v: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}
