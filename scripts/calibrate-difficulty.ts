/**
 * 难度标定 —— 实测五档的棋力阶梯。
 *
 * 为什么要有这个脚本：
 * 难度档的「分数」不是拍脑袋写的，也不是引擎参数（`UCI_Elo` 那种标称值）——
 * 那是**别抄的一张表**，会悄悄漂移。这里把两件事做成可复算的：
 *
 *  1. **送子率画像**：每档相对满血引擎的每步平均损失（厘兵）+ 送子率；
 *  2. **阶梯对局**：相邻两档各打 N 局，弱档得分率 → Elo 差。
 *     阶梯必须**严格单调**（每一档确实比下一档弱），否则这档位就是假的。
 *
 * 用法：
 *   npm run calibrate:difficulty              # 完整跑（每对 10 局）
 *   npm run calibrate:difficulty -- --games=4  # 快跑
 *
 * 需要本机有原生 Stockfish（`stockfish` 在 PATH 里，或 STOCKFISH_PATH 指过去）。
 *
 * ⚠️ **测量噪声**：Stockfish 的技能档着法带随机性（同一参数连跑结果不同），
 * 所以单看「每步损失」很抖（同一配置两次测能差 20~30cp）。
 * **阶梯结论以对局胜率为准**，损失画像只作旁证。
 */
import { Chess } from 'chess.js';
import { UciEngine } from '../src/lib/engine/uci';
import { discoverEngineSource } from '../src/lib/engine/engine-source';
import {
  DIFFICULTY_ORDER,
  DIFFICULTY_TUNING,
  refEloOf,
  type Difficulty,
} from '../src/lib/engine/difficulty';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function fmt(n: number): string {
  return n.toFixed(1);
}

/** 胜率 → Elo 差（标准期望得分公式） */
function eloDiff(score: number): number {
  if (score >= 0.999) return 800;
  if (score <= 0.001) return -800;
  return -400 * Math.log10(1 / score - 1);
}

/** 命令行参数：--games=N */
function gamesArg(): number {
  const arg = process.argv.find((a) => a.startsWith('--games='));
  const n = arg ? Number(arg.slice('--games='.length)) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 10;
}

/** 把某档的限强写进引擎 */
function applyTier(eng: UciEngine, difficulty: Difficulty): void {
  const t = DIFFICULTY_TUNING[difficulty];
  // UCI_LimitStrength 必须关着 —— 官方文档：它会覆盖 Skill Level
  eng.setOption('UCI_LimitStrength', 'false');
  eng.setOption('Skill Level', t.skill);
}

async function main(): Promise<void> {
  const source = discoverEngineSource();
  if (!source) {
    console.error('❌ 本机找不到 Stockfish（PATH 里没有，或 STOCKFISH_PATH 没指对）');
    process.exit(1);
  }
  console.log(`引擎：${source.label}\n`);

  const GAMES = gamesArg();
  console.log(`阶梯对局：每对 ${GAMES} 局\n`);

  const engA = new UciEngine(source.command, source.args);
  const engB = new UciEngine(source.command, source.args);
  await engA.start();
  await engB.start();

  // ---------- Phase 1：送子率画像（旁证：每档相对满血引擎弱多少） ----------
  {
    const ref = new UciEngine(source.command, source.args);
    await ref.start();
    ref.setOption('UCI_LimitStrength', 'false');
    ref.setOption('Skill Level', 19);

    const fens: string[] = [];
    {
      const g = new Chess();
      for (let ply = 0; ply < 70 && !g.isGameOver(); ply += 1) {
        const fen = g.fen();
        if (ply >= 6 && ply % 2 === 0) fens.push(fen);
        const best = await ref.search({ fen, timeMs: 800 });
        try {
          g.move({ from: best.from, to: best.to, ...(best.promotion ? { promotion: best.promotion } : {}) });
        } catch {
          break;
        }
      }
    }

    /** 走子方视角的分值（> 0 表示走子方占优） */
    const scoreOf = async (fen: string): Promise<number> => {
      const best = await ref.search({ fen, depth: 12, timeMs: 2000 });
      return best.scoreCp ?? 0;
    };

    console.log('== Phase 1：送子率画像（相对满血引擎，每步损失中位数） ==');
    for (const d of DIFFICULTY_ORDER) {
      const t = DIFFICULTY_TUNING[d];
      const losses: number[] = [];
      let blunders = 0;
      for (const fen of fens) {
        const before = await scoreOf(fen);
        applyTier(engA, d);
        const best = await engA.search({ fen, timeMs: t.timeMs });
        const g = new Chess(fen);
        try {
          g.move({ from: best.from, to: best.to, ...(best.promotion ? { promotion: best.promotion } : {}) });
        } catch {
          continue;
        }
        // 走出之后轮到对手：对手的分值取反就是走子方的分值
        const after = await scoreOf(g.fen());
        const loss = before + after;
        losses.push(loss);
        if (loss >= 150) blunders += 1;
      }
      losses.sort((a, b) => a - b);
      const med = losses.length ? losses[Math.floor(losses.length / 2)]! : 0;
      console.log(
        `${d.padEnd(9)} 中位损失=${fmt(med)}cp  送子(≥150cp)=${blunders}/${losses.length}`,
      );
    }
    console.log('');
    ref.terminate();
  }

  /** 弱档在 A 位还是 B 位（轮换，避免固定先手优势） */
  async function playGame(weak: Difficulty, strong: Difficulty, weakIsWhite: boolean): Promise<'w' | 'b' | 'draw'> {
    const g = new Chess();
    for (let ply = 0; ply < 200; ply += 1) {
      if (g.isGameOver()) break;
      if (g.isDraw() || g.isThreefoldRepetition()) break;
      const side = g.turn() as 'w' | 'b';
      const weakSide = weakIsWhite ? 'w' : 'b';
      const difficulty = side === weakSide ? weak : strong;
      const eng = side === 'w' ? engA : engB;
      applyTier(eng, difficulty);
      const t = DIFFICULTY_TUNING[difficulty];
      const best = await eng.search({ fen: g.fen(), timeMs: t.timeMs });
      try {
        g.move({ from: best.from, to: best.to, ...(best.promotion ? { promotion: best.promotion } : {}) });
      } catch {
        return 'draw';
      }
    }
    if (g.isCheckmate()) return g.turn() === 'w' ? 'b' : 'w';
    return 'draw';
  }

  console.log('弱档\tvs 强档\t弱档胜/和/负\t得分率\tElo 差');
  for (let i = 0; i < DIFFICULTY_ORDER.length - 1; i += 1) {
    const weak = DIFFICULTY_ORDER[i]!;
    const strong = DIFFICULTY_ORDER[i + 1]!;
    let w = 0;
    let d = 0;
    let l = 0;
    for (let g = 0; g < GAMES; g += 1) {
      const weakIsWhite = g % 2 === 0;
      const res = await playGame(weak, strong, weakIsWhite);
      const weakColor = weakIsWhite ? 'w' : 'b';
      if (res === 'draw') d += 1;
      else if (res === weakColor) w += 1;
      else l += 1;
    }
    const s = (w + 0.5 * d) / GAMES;
    console.log(
      `${weak.padEnd(8)}\t${strong.padEnd(9)}\t${w}/${d}/${l}\t\t${fmt(s * 100)}%\t${fmt(eloDiff(s))}`,
    );
  }

  console.log('\n各档参数与参考分：');
  console.log('| 档位 | 分段 | Skill Level | 每步预算 | 参考分 |');
  console.log('| --- | --- | --- | --- | --- |');
  const BANDS: Record<Difficulty, string> = {
    newbie: '入门',
    easy: '初级',
    normal: '中级',
    advanced: '高级',
    hard: '大师',
  };
  for (const d of DIFFICULTY_ORDER) {
    const t = DIFFICULTY_TUNING[d];
    console.log(`| ${d} | ${BANDS[d]} | ${t.skill} | ${t.timeMs}ms | ≈${refEloOf(d)} |`);
  }

  engA.terminate();
  engB.terminate();
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
