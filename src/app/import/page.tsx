'use client';

/**
 * **棋谱导入页** —— /import
 *
 * 把一份**复制来的棋谱**（PGN / 着法文本）变成可以复盘的棋局。
 *
 * ## 为什么复盘能力能直接复用
 *
 * 对局复盘吃的是「服务端记的走子记录」，导入的棋谱是**文本**——
 * 所以 `src/lib/pgn-import.ts` 把它解析成**同一种形状**的走子记录，
 * 复盘那套状态机（`useReplay`）原样拿来用：
 * 上一步 / 下一步 / 自由走棋（双方棋子都能动）/ 还原。
 *
 * ## 页面结构
 *
 *   左：粘贴框 + 导入按钮 + 棋谱（点某一手直接跳过去）
 *   中：棋盘
 *   右：状态（手数 / 结果 / 视角）+ 复盘控制器
 *
 * **页面上不写解释性文字**（用户 2026-11-12 拍板）：
 * 交互靠图标与结构自解释，说明不印在界面上。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  Castle,
  ChevronLeft,
  ChevronRight,
  FileDown,
  FlipHorizontal2,
  RotateCcw,
  Settings,
} from 'lucide-react';
import { useSettings } from '@/hooks/useSettings';
import { useReplay } from '@/hooks/useReplay';
import { useBoardInteraction } from '@/hooks/useBoardInteraction';
import { Board2D } from '@/components/Board2D';
import { PieceGlyph } from '@/components/PieceGlyph';
import { SettingsDialog } from '@/components/SettingsDialog';
import { getBoardTheme } from '@/lib/board-themes';
import { START_FEN } from '@/lib/constants';
import { pieceAt } from '@/lib/chess-engine';
import { parsePgn, PgnParseError, type ImportedGame } from '@/lib/pgn-import';
import type { PieceType } from '@/lib/types';

/** 一行着法（回合号 + 白着 + 黑着） */
interface NotationRow {
  no: number;
  white?: string;
  black?: string;
  /** 这一手在棋谱里的序号（点它 = 跳到第几手） */
  whiteIdx?: number;
  blackIdx?: number;
}

/** 结果 → 一句话 */
function resultText(game: ImportedGame | null): string {
  if (!game) return '';
  if (!game.result) return '未结束';
  if (game.result.winner === 'draw') return '和棋';
  return `${game.result.winner === 'w' ? '白方' : '黑方'}胜`;
}

/**
 * 棋谱里的一手 —— **点一下就跳到那一手**。
 *
 * 棋谱是「边看边参照」的东西（用户 2026-11-13 拍板：常驻面板，不做弹窗），
 * 所以它常驻在左列；能直接跳过去才叫「参照」。
 */
function MoveButton({
  san,
  index,
  cursor,
  onJump,
}: {
  san?: string;
  /** 这一手在棋谱里的序号（0 起）；空格子没有 */
  index?: number;
  /** 当前游标（已经走了几手） */
  cursor: number;
  onJump: (n: number) => void;
}) {
  const empty = san === undefined;
  const current = index !== undefined && cursor === index + 1;
  return (
    <button
      className={`san san-btn${empty ? ' empty' : ''}${current ? ' current' : ''}`}
      onClick={() => onJump((index ?? 0) + 1)}
      disabled={empty}
    >
      {san ?? ''}
    </button>
  );
}

export default function ImportPage() {
  const router = useRouter();
  const { settings, uiPrefs, updateSettings, updateUiPrefs } = useSettings();
  const [settingsOpen, setSettingsOpen] = useState(false);

  /** 粘贴框里的文字 */
  const [text, setText] = useState('');
  /** 解析失败的原因（常驻在输入框下面） */
  const [error, setError] = useState<string | null>(null);
  /** 导入出来的棋局（null = 还没导入） */
  const [game, setGame] = useState<ImportedGame | null>(null);
  /**
   * 每次导入给一个**新的标记**。
   *
   * 复盘靠「手数 + 末手时间戳」判断「棋谱换了没有」；
   * 导入的棋谱没有时间戳，两份手数相同的棋谱会被当成同一份
   * （第二份沿用第一份的局面）。带一个自增标记就不会撞。
   */
  const [gameId, setGameId] = useState(0);
  /** 棋盘视角翻转 */
  const [flipped, setFlipped] = useState(false);

  const boardTheme = useMemo(() => getBoardTheme(settings.boardTheme), [settings.boardTheme]);

  const replay = useReplay(game?.moves ?? [], game !== null, {
    startFen: game?.startFen ?? START_FEN,
    startAt: 'begin',
    gameId: String(gameId),
  });

  /*
   * 导入成功 → 复盘从**开局**开始。
   *
   * 复盘 hook 内部在棋谱变化时已经复位过游标（`startAt='begin'` → 0），
   * 这里补上「复盘已开启」那一步。
   */
  useEffect(() => {
    if (game) replay.start(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameId]);

  /** 导入：解析文本，成功就换棋局，失败就把原因留在输入框下面 */
  const doImport = useCallback(() => {
    try {
      const parsed = parsePgn(text);
      setError(null);
      setGame(parsed);
      setGameId((id) => id + 1);
    } catch (err) {
      if (err instanceof PgnParseError) {
        setError(err.message);
        return;
      }
      setError(err instanceof Error ? err.message : '这段棋谱读不懂');
    }
  }, [text]);

  /** 走子：复盘里的**自由走棋**（双方棋子都能动），只在本机算 */
  const handleMove = useCallback(
    (from: string, to: string, promotion?: PieceType) => {
      replay.move(from, to, promotion);
    },
    [replay.move],
  );

  const interaction = useBoardInteraction({
    room: null,
    myColor: 'w',
    onMove: handleMove,
    free: { fen: replay.fen },
  });

  /** 升变的那枚子是哪一方的 */
  const promotionColor = useMemo(
    () =>
      interaction.pendingPromotion
        ? (pieceAt(replay.fen, interaction.pendingPromotion.from)?.color ?? 'w')
        : 'w',
    [interaction.pendingPromotion, replay.fen],
  );

  /** 棋谱按「回合号 白着 黑着」分行；每一手记下自己的序号（点它 = 跳过去） */
  const notation = useMemo<NotationRow[]>(() => {
    const rows: NotationRow[] = [];
    (game?.moves ?? []).forEach((move, index) => {
      const no = Math.floor(index / 2) + 1;
      let row = rows[no - 1];
      if (!row) {
        row = { no };
        rows[no - 1] = row;
      }
      if (move.color === 'w') {
        row.white = move.san;
        row.whiteIdx = index;
      } else {
        row.black = move.san;
        row.blackIdx = index;
      }
    });
    return rows;
  }, [game]);

  /** 棋盘该显示的局面（导入之前是标准开局） */
  const boardFen = game ? replay.fen : START_FEN;
  /** 上一步的箭头（跟着游标走） */
  const lastMove = replay.lastStep ? { from: replay.lastStep.from, to: replay.lastStep.to } : null;

  return (
    <div className="page">
      <header className="topbar container">
        <div className="brand">
          <span className="mark" aria-hidden="true">
            <Castle size={17} />
          </span>
          <span className="brand-text">
            <span>棋谱导入</span>
            <small>Import</small>
          </span>
        </div>
        <div className="topbar-actions">
          <button className="btn small ghost" onClick={() => router.push('/')}>
            <ChevronLeft size={15} aria-hidden="true" />
            大厅
          </button>
          <button
            className="btn small ghost icon-btn"
            onClick={() => setSettingsOpen(true)}
            title="设置"
            aria-label="设置"
          >
            <Settings size={19} aria-hidden="true" />
          </button>
        </div>
      </header>

      <main className="container wide import-grid">
        {/* ---------- 左：粘贴 + 棋谱 ---------- */}
        <div className="card import-col-left">
          <div className="section-head">
            <div className="section-title">
              <span className="eyebrow">Import</span>
              <span className="zh">棋谱导入</span>
            </div>
          </div>

          <div className="field">
            <label htmlFor="pgn-input">棋谱</label>
            <textarea
              id="pgn-input"
              className="input import-textarea"
              value={text}
              spellCheck={false}
              placeholder="1. e4 e5 2. Nf3 Nc6 …"
              onChange={(e) => {
                setText(e.target.value);
                // 边改边把错误撤掉：用户已经在纠正了
                if (error) setError(null);
              }}
            />
            {error && (
              <span className="field-error" id="pgn-error" role="alert">
                {error}
              </span>
            )}
          </div>

          <div className="btn-row">
            <button className="btn primary" onClick={doImport}>
              <FileDown size={15} aria-hidden="true" />
              导入
            </button>
          </div>

          {game && (
            <>
              <div className="section-head import-notation-head">
                <div className="section-title">
                  <span className="eyebrow">Notation</span>
                  <span className="zh">棋谱</span>
                </div>
                <span className="section-meta">{game.moves.length} 手</span>
              </div>
              <div className="notation-list import-notation">
                {notation.map((row) => (
                  <div className="notation-row" key={row.no}>
                    <span className="no">{row.no}.</span>
                    <MoveButton
                      san={row.white}
                      index={row.whiteIdx}
                      cursor={replay.cursor}
                      onJump={replay.goTo}
                    />
                    <MoveButton
                      san={row.black}
                      index={row.blackIdx}
                      cursor={replay.cursor}
                      onJump={replay.goTo}
                    />
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        {/* ---------- 中：棋盘 ---------- */}
        <div className="import-col-board">
          <div className="board-area import-board-area">
            <div className="board-panel">
              <Board2D
                fen={boardFen}
                interaction={interaction}
                flipped={flipped}
                lastMove={lastMove}
                theme={boardTheme}
                pieceStyle={settings.pieceStyle}
                pieceMaterial={settings.pieceMaterial}
              />
              {interaction.pendingPromotion && (
                <div className="overlay" onClick={interaction.cancelPromotion}>
                  <div className="promotion-box" onClick={(e) => e.stopPropagation()}>
                    <p>兵升变为</p>
                    <div className="promotion-options">
                      {(['q', 'r', 'b', 'n'] as const).map((p) => (
                        <button key={p} onClick={() => interaction.choosePromotion(p)}>
                          <PieceGlyph
                            type={p}
                            color={promotionColor}
                            size={52}
                            style={settings.pieceStyle}
                            material={settings.pieceMaterial}
                          />
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* ---------- 右：状态 + 复盘控制器 ---------- */}
        <div className="card import-col-right">
          <div className="section-head">
            <div className="section-title">
              <span className="eyebrow">Replay</span>
              <span className="zh">复盘</span>
            </div>
            <span className="section-meta">{resultText(game)}</span>
          </div>

          <div className="practice-readout">
            <span className="practice-readout-label">手数</span>
            <span className="practice-readout-value">
              {game ? `${replay.cursor} / ${replay.total}` : '—'}
            </span>
          </div>
          <div className="practice-readout">
            <span className="practice-readout-label">视角</span>
            <span className="practice-readout-value">{flipped ? '黑方在下' : '白方在下'}</span>
          </div>
          <div className="practice-readout">
            <span className="practice-readout-label">白方</span>
            <span className="practice-readout-value">{game?.whiteName ?? '—'}</span>
          </div>
          <div className="practice-readout">
            <span className="practice-readout-label">黑方</span>
            <span className="practice-readout-value">{game?.blackName ?? '—'}</span>
          </div>

          <div className="btn-row import-controls">
            <button
              className="btn small"
              onClick={replay.reset}
              disabled={!game}
              title={replay.free ? '回到自由走棋之前的棋盘' : '回到开局局面，重新看一遍'}
            >
              <RotateCcw size={15} aria-hidden="true" />
              还原
            </button>
            {/*
              **自由走棋之后，上一步/下一步藏掉** ——
              跟对局复盘同一套规则（沙盒里的局面不在棋谱上，
              「下一步」会从「我随手走的一步」硬跳到「棋谱的下一手」）。
            */}
            {!replay.free && (
              <>
                <button
                  className="btn small"
                  onClick={replay.prev}
                  disabled={!game || !replay.canPrev}
                  title="上一步"
                >
                  <ChevronLeft size={15} aria-hidden="true" />
                  上一步
                </button>
                <button
                  className="btn small"
                  onClick={replay.next}
                  disabled={!game || !replay.canNext}
                  title="下一步"
                >
                  下一步
                  <ChevronRight size={15} aria-hidden="true" />
                </button>
              </>
            )}
          </div>

          <div className="btn-row import-controls">
            <button
              className="btn small ghost icon-only"
              onClick={() => setFlipped((f) => !f)}
              title="翻转视角"
              aria-label="翻转视角"
            >
              <FlipHorizontal2 size={15} aria-hidden="true" />
            </button>
          </div>
        </div>
      </main>

      <SettingsDialog
        open={settingsOpen}
        settings={settings}
        uiPrefs={uiPrefs}
        onChange={updateSettings}
        onUiPrefsChange={updateUiPrefs}
        onClose={() => setSettingsOpen(false)}
      />
    </div>
  );
}
