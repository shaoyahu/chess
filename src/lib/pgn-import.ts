/**
 * **棋谱导入** —— 把一份**复制来的棋谱**（PGN / SAN 文本）解析成能复盘的着法。
 *
 * ## 为什么要有这一层
 *
 * 复盘能力早就有（`src/lib/replay.ts`），但它吃的是**服务端记的走子记录**。
 * 用户手里的棋谱是**从别处复制来的文本**（棋谱网站、聊天记录、自己的笔记），
 * 服务端根本没见过它 —— 所以要先把文本变成**同一套走子记录**，
 * 复盘那套能力才能原样复用（不用重写一遍「上一步/下一步/自由走棋/还原」）。
 *
 * ## 认得的东西
 *
 *  - **PGN 头标签**：`[White "…"]` `[FEN "…"]` `[Result "1-0"]` 等；
 *  - **正文**：`1. e4 e5 2. Nf3 Nc6 …`，回合号可带可不带；
 *  - **结果**：`1-0` / `0-1` / `1/2-1/2` / `*`；
 *  - **注释**：`{…}`（可嵌套）与 `;` 到行尾 —— 整段丢掉，不影响主线；
 *  - **变着**：`( … )` —— **只取主线**（变着是「如果对手这么走」，不是这盘棋的着法）；
 *  - **NAG**：`$1` 这类数字标注 —— 丢掉；
 *  - **记谱上的小写法**：`0-0` → `O-O`、`e8Q` → `e8=Q`；
 *  - **UCI 写法**：`e2e4` → 按起点终点走一步（有些工具导出的是这种）。
 *
 * ## 不认得的东西（明确报错，不猜）
 *
 *  - 非法着法 → 报「第 N 手 `xxx` 不是合法着法」，**不静默截断**；
 *  - 非标准变体（`[Variant "Crazyhouse"]` 之类）→ 明确说「暂不支持」。
 *
 * 静默截断最坏：用户粘了一份残谱，页面显示「导入成功」，少了一半棋他自己不知道。
 */
import { Chess, type Move } from 'chess.js';
import { START_FEN } from './constants';
import { statusOf } from './chess-engine';
import type { GameResult, MoveRecord } from './types';

/** 导入出来的一盘棋 */
export interface ImportedGame {
  /** PGN 头标签（没有 PGN 头就是空对象） */
  headers: Record<string, string>;
  /** 起始局面：`[FEN "…"]` 里的局面，没有就是标准开局 */
  startFen: string;
  /** 着法（SAN 记谱 + 起点终点，跟服务端记的走子记录同一种形状） */
  moves: MoveRecord[];
  /** 结果（棋谱没写结果就没有） */
  result?: GameResult;
  /** 白方名字（棋谱没写就是「白方」） */
  whiteName: string;
  /** 黑方名字 */
  blackName: string;
}

/** 解析失败 —— 页面拿它显示「哪里错了」 */
export class PgnParseError extends Error {
  /** 出错的那一枚着法（没有就是 undefined） */
  readonly token?: string;
  /** 出错的是第几手（从 1 开始） */
  readonly moveNumber?: number;

  constructor(message: string, token?: string, moveNumber?: number) {
    super(message);
    this.name = 'PgnParseError';
    this.token = token;
    this.moveNumber = moveNumber;
  }
}

/** 结果串 → 结果对象 */
const RESULT_BY_TOKEN: Record<string, GameResult> = {
  '1-0': { winner: 'w', reason: 'resign' },
  '0-1': { winner: 'b', reason: 'resign' },
  '1/2-1/2': { winner: 'draw', reason: 'draw' },
};

/** 认得的变体（其余一律拒绝 —— 别把变体当标准棋谱硬解） */
const SUPPORTED_VARIANTS = new Set(['standard', 'from position', 'normal']);

/**
 * 解析一份棋谱。
 *
 * @param text 复制来的棋谱文本（PGN 或纯着法都行）
 * @throws PgnParseError 文本里没有着法 / 着法非法 / 变体不支持
 */
export function parsePgn(text: string): ImportedGame {
  const source = text.replace(/\r\n?/g, '\n');
  const headers = parseHeaders(source);
  const startFen = resolveStartFen(headers);
  const game = new Chess(startFen);

  const moves: MoveRecord[] = [];
  let result: GameResult | undefined;

  for (const raw of tokenizeMovetext(source)) {
    const token = raw.trim();
    if (!token) continue;

    // 结果串（正文末尾的 1-0 之类）
    if (token in RESULT_BY_TOKEN) {
      result = RESULT_BY_TOKEN[token];
      continue;
    }
    // 回合号 / NAG / 省略号 —— 不是着法
    if (isNonMoveToken(token)) continue;

    const moveNumber = moves.length + 1;
    const move = applyToken(game, token);
    if (!move) {
      throw new PgnParseError(`第 ${moveNumber} 手「${token}」不是合法着法`, token, moveNumber);
    }
    moves.push({
      from: move.from,
      to: move.to,
      piece: move.piece,
      color: move.color,
      san: move.san,
      captured: move.captured,
      promotion: move.promotion,
      flags: move.flags,
      ts: moveNumber,
    });
  }

  if (moves.length === 0) {
    throw new PgnParseError('这段文字里没有可导入的着法');
  }

  /*
   * 结果以**棋盘实际状态**为准。
   *
   * 棋谱末尾写了 `1-0`，但最后一步其实还在下（有人只粘了前半盘）——
   * 那就该说「还没下完」，而不是报一个假的胜负。
   * 局面本身能判定的终局（将死/逼和/子力不足…）比棋谱里写的字符串准。
   */
  const status = statusOf(game.fen());
  if (status.over && status.result) {
    result = status.result;
  } else if (!result && headers.Result) {
    result = RESULT_BY_TOKEN[headers.Result];
  }

  return {
    headers,
    startFen,
    moves,
    result,
    whiteName: headers.White || '白方',
    blackName: headers.Black || '黑方',
  };
}

/* ------------------------------------------------------------------ */
/* 头标签                                                              */
/* ------------------------------------------------------------------ */

/**
 * 抓 PGN 头标签。
 *
 * 头标签的写法有两种：`[Key "Value"]`（标准）和 `[Key Value]`（有人手写）。
 * 两种都认。
 */
export function parseHeaders(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  const re = /^[ \t]*\[[ \t]*([A-Za-z0-9_]+)[ \t]+(?:"([^"]*)"|([^\]]*?))[ \t]*\][ \t]*$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const key = m[1];
    if (headers[key] !== undefined) continue; // 重复标签取第一个
    headers[key] = m[2] !== undefined ? m[2] : (m[3] ?? '').trim();
  }
  return headers;
}

/** 起始局面：`[FEN "…"]` 优先，其次标准开局 */
function resolveStartFen(headers: Record<string, string>): string {
  const variant = (headers.Variant ?? 'standard').trim().toLowerCase();
  if (!SUPPORTED_VARIANTS.has(variant)) {
    throw new PgnParseError(`暂不支持「${headers.Variant}」这种变体`);
  }
  const fen = headers.FEN?.trim();
  if (!fen) return START_FEN;
  try {
    // 验一下这个 FEN 是不是真的能开局 —— 不合法就别往下走
    new Chess(fen);
  } catch {
    throw new PgnParseError(`起始局面不合法：${fen}`);
  }
  return fen;
}

/* ------------------------------------------------------------------ */
/* 正文切词                                                            */
/* ------------------------------------------------------------------ */

/**
 * 把正文切成一枚枚 token。
 *
 * 丢掉的：注释（`{…}` / `;…`）、变着（`( … )` 里的全部）、NAG（`$1`）。
 * 保留的：回合号（后面再过滤）、着法、结果串。
 *
 * 变着整段丢掉是有意的：**主线才是这盘棋走过的路**，
 * 括号里是「对手如果那么走会怎样」的假设。
 */
export function tokenizeMovetext(text: string): string[] {
  const tokens: string[] = [];
  let buf = '';
  let depth = 0; // 变着嵌套层数

  const flush = (): void => {
    if (buf) {
      // 变着里的 token 一律丢掉（主线才是这盘棋走过的路）
      if (depth === 0) tokens.push(buf);
      buf = '';
    }
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    // 头标签行 —— 不是正文
    if (ch === '[' && depth === 0) {
      const close = text.indexOf(']', i);
      if (close !== -1 && !text.slice(i, close).includes('\n')) {
        flush();
        i = close + 1;
        continue;
      }
    }

    // 花括号注释（可嵌套）
    if (ch === '{') {
      flush();
      let level = 0;
      while (i < text.length) {
        if (text[i] === '{') level += 1;
        else if (text[i] === '}') {
          level -= 1;
          if (level === 0) {
            i += 1;
            break;
          }
        }
        i += 1;
      }
      continue;
    }

    // 分号注释 —— 到行尾
    if (ch === ';') {
      flush();
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }

    // 变着 —— 整段跳过
    if (ch === '(') {
      flush();
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      flush();
      if (depth > 0) depth -= 1;
      i += 1;
      continue;
    }

    if (/\s/.test(ch)) {
      flush();
      i += 1;
      continue;
    }

    buf += ch;
    i += 1;
  }
  flush();
  return tokens;
}

/** 不是着法的 token（回合号、NAG、省略号） */
function isNonMoveToken(token: string): boolean {
  if (/^\d+\.*$/.test(token)) return true; // 12. / 12...
  if (/^\d+\.+$/.test(token)) return true; // 12....
  if (/^\$\d+$/.test(token)) return true; // $1
  if (token === '...') return true;
  return false;
}

/* ------------------------------------------------------------------ */
/* 着法                                                                */
/* ------------------------------------------------------------------ */

/**
 * 把一枚 token 走成一步棋。
 *
 * 认三种写法：
 *  1. **SAN**（`Nf3`、`exd5`、`O-O`、`e8=Q`）—— 主力；
 *  2. **SAN 的小写法**（`0-0`、`e8Q`）—— 先归一化再走；
 *  3. **UCI**（`e2e4`、`e7e8q`）—— 按起点终点走。
 *
 * @returns 走不了就 null（调用方负责报错）
 */
export function applyToken(game: Chess, token: string): Move | null {
  const san = normalizeSan(token);

  // UCI 写法：e2e4 / e7e8q
  const uci = /^([a-h][1-8])([a-h][1-8])([qrbn]?)$/i.exec(san);
  if (uci) {
    try {
      return game.move({
        from: uci[1],
        to: uci[2],
        promotion: (uci[3] || 'q').toLowerCase() as 'q' | 'r' | 'b' | 'n',
      });
    } catch {
      return null;
    }
  }

  try {
    return game.move(san);
  } catch {
    return null;
  }
}

/** 把记谱上的小写法归一化成 chess.js 认的写法 */
export function normalizeSan(token: string): string {
  let t = token.trim();
  // 回合号和着法粘在一起（`1.e4`）—— 把回合号削掉
  t = t.replace(/^\d+\.*(?=[A-Za-z])/, '');
  // 王车易位：0-0-0 → O-O-O（必须先替换长的那个）
  t = t.replace(/^0-0-0/, 'O-O-O').replace(/^0-0/, 'O-O');
  // 升变缺 '='：e8Q → e8=Q
  t = t.replace(/^([a-h][18])([QRBN])$/i, '$1=$2');
  return t;
}
