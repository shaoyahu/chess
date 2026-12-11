/**
 * 真实对局的 AI 强度体检 —— 把**真实对局**里 AI 的着法逐手算损失。
 *
 * 为什么要有这个工具（2026-12-11 实测出来的）：
 * 合成对局能测出「档与档的相对强弱」，但测不出「这一档到底有多强」——
 * 而后者正是「入门 ≈1320 分」这类标称能不能兑现的关键。
 * 直接拿服务器 `.data/rooms.json` 里的真实对局，
 * 用满血引擎评估每一个 AI 着法造成的损失，得到**真实棋力画像**。
 *
 * 用法：
 *   scp server:/opt/lan-chess/.data/rooms.json /tmp/rooms.json
 *   npx tsx scripts/analyze-real-games.ts /tmp/rooms.json
 */
import { readFileSync } from 'node:fs';
import { Chess } from 'chess.js';
import { UciEngine } from '../src/lib/engine/uci';
import { discoverEngineSource } from '../src/lib/engine/engine-source';

interface MoveRec {
  from: string;
  to: string;
  promotion?: string;
  color: string;
  san: string;
}

const raw = JSON.parse(readFileSync(process.argv[2] ?? '/tmp/rooms.json', 'utf-8')) as Array<{
  state: {
    code: string;
    difficulty: string;
    seats: Record<string, { isAI?: boolean; color?: 'w' | 'b' }>;
    moves: MoveRec[];
  };
}>;

const source = discoverEngineSource();
if (!source) {
  console.error('找不到 Stockfish');
  process.exit(1);
}

async function main(): Promise<void> {
  const src = source!;
  const ref = new UciEngine(src.command, src.args);
  await ref.start();

  const scoreOf = async (fen: string): Promise<number | null> => {
    try {
      const best = await ref.search({ fen, depth: 11, timeMs: 3000, clearHash: true });
      return best.scoreCp ?? 0;
    } catch {
      return null;
    }
  };

  for (const entry of raw) {
    const s = entry.state;
    const aiColor = Object.values(s.seats).find((x) => x.isAI)?.color ?? 'b';
    const g = new Chess();
    const losses: { ply: number; san: string; loss: number; bestSan: string | null }[] = [];
    let ply = 0;
    for (const mv of s.moves) {
      const before = g.fen();
      const turn = g.turn();
      let played;
      try {
        played = g.move({
          from: mv.from,
          to: mv.to,
          ...(mv.promotion ? { promotion: mv.promotion as 'q' | 'r' | 'b' | 'n' } : {}),
        });
      } catch {
        break;
      }
      ply += 1;
      if (turn === aiColor) {
        // 走之前的局面：满血最优分值
        const beforeScore = await scoreOf(before);
        // 该局面下满血的最佳着法
        let bestUci: string | null = null;
        try {
          const best = await ref.search({ fen: before, depth: 11, timeMs: 3000, clearHash: true });
          bestUci = best.uci;
        } catch {
          bestUci = null;
        }
        // 走之后：轮到对手，分值取反就是走子方的损失
        const afterScore = await scoreOf(g.fen());
        if (beforeScore === null || afterScore === null) {
          continue;
        }
        const loss = beforeScore + afterScore;
        losses.push({
          ply,
          san: played.san,
          loss,
          bestSan: bestUci,
        });
      }
    }
    losses.sort((a, b) => a.loss - b.loss);
    const vals = losses.map((l) => l.loss);
    const med = vals.length ? vals[Math.floor(vals.length / 2)]! : 0;
    const mean = vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : 0;
    const blunders = vals.filter((v) => v >= 150).length;
    console.log(
      `房间 ${s.code}  难度=${s.difficulty}  AI步数=${losses.length}  每步损失 中位=${med}cp 均值=${mean}cp  送子(≥150cp)=${blunders}/${vals.length}`,
    );
    console.log(
      '   最差几步: ' +
        losses
          .slice(-4)
          .reverse()
          .map((l) => `${l.san}(${l.loss}cp)`)
          .join(' '),
    );
  }
  ref.terminate();
}

void main();
