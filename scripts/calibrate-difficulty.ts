/**
 * 难度强度标定 —— 实测「搜索深度上限 → 真实棋力」的曲线。
 *
 * 为什么要有这个脚本（2026-12-11 实测出来的）：
 *
 * 之前用 **Stockfish 的 Skill Level** 做难度，标称分数取自官方公开刻度。
 * 实测（真实对局逐手算损失）发现：
 *   - Skill Level 在**短时间预算**下的弱化幅度远小于标称 ——
 *     满血 SF 在 150ms 内本来就有 ≈2000 分，技能档只能在上头再削一点；
 *   - 于是界面上的「入门 ≈1320 分」与真实棋力**对不上**（真实 ≈2000）。
 *
 * 结论：Skill Level 的弱化幅度**不可预测**（取决于时间预算、局面、引擎版本），
 * 不能拿它当强度轴。强度轴改用 **搜索深度上限**：
 *   - 深度 → 强度是**单调、可复现、可实测**的；
 *   - 界面上的分数改用本脚本实测出来的值（不再是抄来的刻度）。
 *
 * 深度上限一直被人担心「让时间预算形同虚设」—— 那是**旧结论**：
 * 时间预算形同虚设只说明"玩家感知的思考时长"不准，
 * 而现在界面上的分数是**实测**的，标称与真实状态是对得上的。
 *
 * 用法：
 *   npx tsx scripts/calibrate-strength.ts --games=10
 *   npx tsx scripts/calibrate-strength.ts --games=6 --depths=3,6,9,12,16,20
 *
 * 注意：这脚本会连着跑几十局，**在生产服务器上跑会占一核** ——
 * 用 nice 降优先级跑，别在有人下棋的时候跑。
 */

import { Chess } from 'chess.js';
import { UciEngine } from '../src/lib/engine/uci';
import { discoverEngineSource } from '../src/lib/engine/engine-source';
import {
  DIFFICULTY_ORDER,
  DIFFICULTY_REF_ELO,
  DIFFICULTY_TUNING,
  type Difficulty,
} from '../src/lib/engine/difficulty';

/** 一个候选难度档 */
interface Candidate {
  /** 搜索深度上限（主轴） */
  depth: number;
  /** 每步时间上限（毫秒，兜底：深度先到就停） */
  timeMs: number;
}

/** 每步时间上限：给足让深度先到，但保留病局兜底 */
function timeMsFor(depth: number): number {
  return Math.max(300, depth * 250);
}

function argOf(name: string): string | undefined {
  return process.argv.find((a) => a.startsWith(`--${name}=`));
}

/** 取 `--name=a,b,c` 里的值部分（不要拿整串去 split） */
function argValues(name: string): string[] | undefined {
  const raw = argOf(name);
  if (!raw) return undefined;
  return raw.slice(raw.indexOf('=') + 1).split(',').map((s) => s.trim()).filter(Boolean);
}

function argInt(name: string, fallback: number): number {
  const raw = argOf(name);
  if (!raw) return fallback;
  const n = Number(raw.slice(name.length + 3));
  return Number.isFinite(n) ? n : fallback;
}

/** 得分率 → Elo 差（标准公式） */
function eloDiff(score: number): number {
  if (score <= 0) return -800;
  if (score >= 1) return 800;
  return -400 * Math.log10(1 / score - 1);
}

function fmt(n: number): string {
  return n.toFixed(0).padStart(5);
}

/**
 * 参照档的绝对分。
 *
 * Elo 差是精确的（实测），但**绝对分需要一个锚**。这里锚在
 * 「Stockfish 单线程、每步 1200ms 的满血上限」上，取 2500。
 *
 * 依据：官方公开刻度里 skill 20 = 3190 是 **60s+0.6s、默认线程** 下标定的；
 * 生产服务器是**单线程 + 16MB hash + 每步 1200ms**，远达不到那个条件，
 * 单线程短时限的满血强度在 2400~2600 区间，取中值 2500（不确定度约 ±100）。
 *
 * 玩家看到的是「大概什么分段」，±100 不影响判断；
 * 但**档与档之间的差值是实测出来的**，那才是关键。
 */
const ANCHOR_ELO = argInt('anchor', 2500);

async function main(): Promise<void> {
  const source = discoverEngineSource();
  if (!source) {
    console.error('❌ 找不到 Stockfish（PATH 里没有，或 STOCKFISH_PATH 没指对）');
    process.exit(1);
  }
  const games = argInt('games', 10);
  const depthArg = argValues('depths');
  // 固定时间上限（让深度先到，测「纯深度」的强度曲线）；
  // 不给就用「随深度放大」的生产同款策略。
  const fixedMs = argOf('fixedms') ? argInt('fixedms', 3000) : undefined;

  const ladder = process.argv.includes('--ladder');

  let candidates: Candidate[];
  let ref: Candidate;
  let mode: string;
  if (depthArg) {
    // 探索模式：候选深度曲线 —— 用来挑五档该用哪些深度
    mode = '探索：深度 → 强度曲线';
    candidates = depthArg
      .map((d) => Number(d))
      .filter((n) => Number.isFinite(n) && n > 0)
      .map((depth) => ({ depth, timeMs: fixedMs ?? timeMsFor(depth) }));
    ref = candidates[candidates.length - 1]!;
  } else {
    // 默认模式：**当前生产表**五档 vs 参照档 —— 用来核验/更新 DIFFICULTY_REF_ELO
    mode = ladder ? '生产表五档 · 逐级对局' : '生产表五档（DIFFICULTY_TUNING）';
    candidates = DIFFICULTY_ORDER.map((d) => ({
      depth: DIFFICULTY_TUNING[d].depth,
      timeMs: DIFFICULTY_TUNING[d].timeMs,
    }));
    ref = candidates[candidates.length - 1]!;
  }

  console.log(`引擎：${source.label}`);
  console.log(`模式：${mode}`);
  console.log(`每对 ${games} 局，交替先手`);
  console.log(`参照档：depth=${ref.depth} timeMs=${ref.timeMs}（锚定 ${ANCHOR_ELO} 分）\n`);

  const engA = new UciEngine(source.command, source.args);
  const engB = new UciEngine(source.command, source.args);
  await engA.start();
  await engB.start();

  /** 一局：a 是候选档，b 是参照档 */
  async function playGame(a: Candidate, b: Candidate, aIsWhite: boolean): Promise<'w' | 'b' | 'draw'> {
    const g = new Chess();
    for (let ply = 0; ply < 200; ply += 1) {
      if (g.isGameOver()) break;
      if (g.isDraw() || g.isThreefoldRepetition()) break;
      const side = g.turn() as 'w' | 'b';
      const aIsTurn = side === (aIsWhite ? 'w' : 'b');
      const c = aIsTurn ? a : b;
      const eng = side === 'w' ? engA : engB;
      const best = await eng.search({
        fen: g.fen(),
        depth: c.depth,
        timeMs: c.timeMs,
        // 每局清一次哈希：跨局残留的表项会改变剪枝路径，让两档的对比不公平
        clearHash: ply === 0,
      });
      try {
        g.move({ from: best.from, to: best.to, ...(best.promotion ? { promotion: best.promotion } : {}) });
      } catch {
        return 'draw';
      }
    }
    if (g.isCheckmate()) return g.turn() === 'w' ? 'b' : 'w';
    return 'draw';
  }

  // ---------- 逐级对局模式 ----------
  //
  // 为什么需要它：「每档 vs 最强档」在弱档全是 0 胜 0 和，分辨不出档间差值
  // （实测：depth 2/4/6 对 depth 16 都是 0/0/6）。
  // 逐级测（d1 vs d2、d2 vs d3…）才能把整条阶梯的**相邻差值**测出来，
  // 再从最强档往回累加，每一档的分数就有了实测依据。
  if (ladder) {
    console.log('弱档\t强档\t弱档胜/和/负\t得分率\tElo 差\t累计');
    const diffs: { weak: string; strong: string; diff: number }[] = [];
    for (let i = 0; i < candidates.length - 1; i += 1) {
      const weak = candidates[i]!;
      const strong = candidates[i + 1]!;
      let w = 0;
      let d = 0;
      let l = 0;
      for (let g = 0; g < games; g += 1) {
        const weakIsWhite = g % 2 === 0;
        const res = await playGame(weak, strong, weakIsWhite);
        const weakColor = weakIsWhite ? 'w' : 'b';
        if (res === 'draw') d += 1;
        else if (res === weakColor) w += 1;
        else l += 1;
      }
      const sc = (w + 0.5 * d) / games;
      const diff = eloDiff(sc);
      diffs.push({ weak: `d${weak.depth}`, strong: `d${strong.depth}`, diff });
      console.log(
        `d${String(weak.depth).padEnd(5)}\td${String(strong.depth).padEnd(5)}\t${w}/${d}/${l}\t	${(sc * 100).toFixed(1)}%\t${fmt(diff)}\t${fmt(diff)}`,
      );
    }
    console.log('\n从最强档往回累加（最强档锚定 ' + ANCHOR_ELO + ' 分）：');
    const order = [...candidates].reverse();
    let acc = 0;
    const elos: number[] = [];
    for (let i = 0; i < order.length; i += 1) {
      if (i > 0) {
        const pair = diffs.find((x) => x.weak === `d${order[i]!.depth}`);
        acc += pair ? pair.diff : 0;
      }
      elos.push(ANCHOR_ELO + acc);
      console.log(`  d${String(order[i]!.depth).padEnd(3)} ≈${Math.round(ANCHOR_ELO + acc)} 分`);
    }
    engA.terminate();
    engB.terminate();
    return;
  }

  console.log('候选档\tdepth\t预算ms\t胜/和/负\t得分率\tElo 差\t折算分');
  const rows: { c: Candidate; elo: number; score: number }[] = [];
  for (const c of candidates) {
    let w = 0;
    let d = 0;
    let l = 0;
    for (let g = 0; g < games; g += 1) {
      const aIsWhite = g % 2 === 0;
      const res = await playGame(c, ref, aIsWhite);
      const aColor = aIsWhite ? 'w' : 'b';
      if (res === 'draw') d += 1;
      else if (res === aColor) w += 1;
      else l += 1;
    }
    const s = (w + 0.5 * d) / games;
    const diff = eloDiff(s);
    const elo = ANCHOR_ELO + diff;
    rows.push({ c, elo, score: s });
    console.log(
      `${('d' + c.depth).padEnd(8)}\t${String(c.depth).padEnd(6)}\t${String(c.timeMs).padEnd(8)}\t${w}/${d}/${l}\t\t${(s * 100).toFixed(1)}%\t${fmt(diff)}\t${Math.round(elo)}`,
    );
  }

  console.log('\n按棋力排序（弱 → 强）：');
  rows.sort((x, y) => x.elo - y.elo);
  for (const r of rows) {
    console.log(`  depth=${String(r.c.depth).padEnd(3)} timeMs=${String(r.c.timeMs).padEnd(5)} ≈${Math.round(r.elo)} 分（实测）`);
  }

  if (!depthArg) {
    console.log('\n生产表当前填的参考分（对照用）：');
    for (const d of DIFFICULTY_ORDER) {
      const t = DIFFICULTY_TUNING[d];
      console.log(
        `  ${d.padEnd(9)} depth=${String(t.depth).padEnd(3)} timeMs=${String(t.timeMs).padEnd(5)} 表里写 ≈${DIFFICULTY_REF_ELO[d]} 分`,
      );
    }
  }
  console.log(
    `\n锚点：参照档 depth=${ref.depth} 折算 ${ANCHOR_ELO} 分（锚 = 单线程满血短时限 ${ANCHOR_ELO}，±100）`,
  );

  engA.terminate();
  engB.terminate();
}

void main();
