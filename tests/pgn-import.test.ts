import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import {
  PgnParseError,
  normalizeSan,
  parseHeaders,
  parsePgn,
  tokenizeMovetext,
} from '@/lib/pgn-import';
import { START_FEN } from '@/lib/constants';
import { buildReplaySteps } from '@/lib/replay';

/** 把一份棋谱的着法拼成 SAN 串 */
function sansOf(text: string): string[] {
  return parsePgn(text).moves.map((m) => m.san);
}

describe('parseHeaders：PGN 头标签', () => {
  it('标准写法 [Key "Value"]', () => {
    const headers = parseHeaders('[Event "Test"]\n[White "球球"]\n[Black "电脑"]');
    expect(headers.Event).toBe('Test');
    expect(headers.White).toBe('球球');
    expect(headers.Black).toBe('电脑');
  });

  it('没引号的写法也认', () => {
    expect(parseHeaders('[Result 1-0]').Result).toBe('1-0');
  });

  it('值里带引号或方括号也不怕（取到闭合引号为止）', () => {
    expect(parseHeaders('[Site "a]b"]').Site).toBe('a]b');
  });
});

describe('tokenizeMovetext：正文切词', () => {
  it('注释 {…} 整段丢掉', () => {
    expect(tokenizeMovetext('e4 {这是一段注释} e5')).toEqual(['e4', 'e5']);
  });

  it('嵌套注释也整段丢掉', () => {
    expect(tokenizeMovetext('e4 {外层 {内层} 还在} e5')).toEqual(['e4', 'e5']);
  });

  it('分号注释丢到行尾', () => {
    expect(tokenizeMovetext('e4 ; 这行后面都不要\n e5')).toEqual(['e4', 'e5']);
  });

  it('变着 (…) 里的着法整段丢掉 —— 主线才是这盘棋走过的路', () => {
    expect(tokenizeMovetext('1. e4 (1. d4 d5) e5')).toEqual(['1.', 'e4', 'e5']);
  });

  it('变着里嵌套变着也整段丢掉', () => {
    expect(tokenizeMovetext('e4 (d4 (c4 c5) d5) e5')).toEqual(['e4', 'e5']);
  });

  it('头标签不是正文', () => {
    expect(tokenizeMovetext('[Event "T"]\n1. e4')).toEqual(['1.', 'e4']);
  });
});

describe('normalizeSan：记谱的小写法', () => {
  it('0-0 → O-O，0-0-0 → O-O-O', () => {
    expect(normalizeSan('0-0')).toBe('O-O');
    expect(normalizeSan('0-0-0')).toBe('O-O-O');
  });

  it('升变缺 = ：e8Q → e8=Q', () => {
    expect(normalizeSan('e8Q')).toBe('e8=Q');
    expect(normalizeSan('b1N')).toBe('b1=N');
  });

  it('回合号粘着着法时削掉回合号', () => {
    expect(normalizeSan('1.e4')).toBe('e4');
    expect(normalizeSan('12...e5')).toBe('e5');
  });

  it('正常写法原样不动', () => {
    expect(normalizeSan('Nf3')).toBe('Nf3');
    expect(normalizeSan('exd5')).toBe('exd5');
  });
});

describe('parsePgn：导入一份棋谱', () => {
  it('PGN（含头标签）→ 着法', () => {
    const game = parsePgn(
      `[Event "Test"]
[White "球球"]
[Black "电脑"]

1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 1-0`,
    );
    expect(game.moves.map((m) => m.san)).toEqual([
      'e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6',
    ]);
    expect(game.whiteName).toBe('球球');
    expect(game.blackName).toBe('电脑');
    expect(game.startFen).toBe(START_FEN);
  });

  it('纯着法（没有头标签）也能导', () => {
    expect(sansOf('e4 e5 Nf3 Nc6')).toEqual(['e4', 'e5', 'Nf3', 'Nc6']);
  });

  it('回合号可带可不带', () => {
    expect(sansOf('1. e4 e5 2. Nf3')).toEqual(sansOf('e4 e5 Nf3'));
  });

  it('走出来的局面跟真走一遍一致', () => {
    const game = parsePgn('e4 e5 Nf3 Nc6 Bc4 Bc5 O-O');
    const live = new Chess(START_FEN);
    for (const m of game.moves) live.move(m.san);
    // 重放出来的最后一步局面 == 真的走一遍的局面
    const steps = buildReplaySteps(game.moves);
    expect(steps[steps.length - 1].fen).toBe(live.fen());
  });

  it('注释与变着都不影响主线', () => {
    expect(sansOf('1. e4 {好棋} e5 (1... c5 {意大利}) 2. Nf3')).toEqual([
      'e4', 'e5', 'Nf3',
    ]);
  });

  it('结果：1-0 / 0-1 / 1/2-1/2', () => {
    expect(parsePgn('e4 e5 1-0').result?.winner).toBe('w');
    expect(parsePgn('e4 e5 0-1').result?.winner).toBe('b');
    expect(parsePgn('e4 e5 1/2-1/2').result?.winner).toBe('draw');
  });

  it('[FEN "…"] 决定起始局面（残局也能导）', () => {
    const game = parsePgn(
      `[SetUp "1"]
[FEN "8/8/8/4k3/8/8/4P3/4K3 w - - 0 1"]

1. e4 Kd4 2. Kd2`,
    );
    expect(game.startFen).toBe('8/8/8/4k3/8/8/4P3/4K3 w - - 0 1');
    expect(game.moves.map((m) => m.san)).toEqual(['e4', 'Kd4', 'Kd2']);
  });

  it('UCI 写法（e2e4）也认', () => {
    expect(sansOf('e2e4 e7e5')).toEqual(['e4', 'e5']);
  });

  it('升变认得（e8=Q 与 e8Q）', () => {
    const game = parsePgn(
      '[FEN "8/4P3/8/8/8/8/8/k5K1 w - - 0 1"]\n1. e8=Q',
    );
    expect(game.moves[0].promotion).toBe('q');
    expect(game.moves[0].san).toBe('e8=Q');
  });

  it('非法着法**报错**（不静默截断 —— 少一半棋用户自己不知道）', () => {
    expect(() => parsePgn('1. e4 e5 2. Qxz9')).toThrow(PgnParseError);
    try {
      parsePgn('1. e4 e5 2. Qxz9');
    } catch (err) {
      expect((err as PgnParseError).moveNumber).toBe(3);
      expect((err as PgnParseError).token).toBe('Qxz9');
    }
  });

  it('一段文字里没有着法 → 报错', () => {
    expect(() => parsePgn('hello world')).toThrow(PgnParseError);
    expect(() => parsePgn('   ')).toThrow(PgnParseError);
  });

  it('非标准变体 → 明确说不支持', () => {
    expect(() => parsePgn('[Variant "Crazyhouse"]\n1. e4')).toThrow(PgnParseError);
  });

  it('不合法��起始局面 → 报错', () => {
    expect(() => parsePgn('[FEN "这不是局面"]\n1. e4')).toThrow(PgnParseError);
  });

  it('同一份棋谱导两次 → 结果一模一样（可重复）', () => {
    const a = parsePgn('1. e4 e5 2. Nf3');
    const b = parsePgn('1. e4 e5 2. Nf3');
    expect(a.moves.map((m) => m.san)).toEqual(b.moves.map((m) => m.san));
    expect(a.startFen).toBe(b.startFen);
  });
});
