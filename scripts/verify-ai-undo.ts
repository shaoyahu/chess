/**
 * 「人机局被将死之后也能撤回」门禁 —— `scripts/verify-ai-undo.ts`
 *
 * 需求（用户原话）：「与人机对战的时候被人机将死了，这个时候也要有撤回按钮，
 * 这样就可以回到被将死的上一步看看是否有其他走法了」。
 *
 * 门禁清单（AU1~AU4）：
 *   AU1 终局（被 AI 将死）时 HUD 里有**可点的「撤回」按钮**（结果卡仍显示将死）。
 *   AU2 点「撤回」→ 回到被将死之前（玩家上一步之前）：结果卡消失、状态回到
 *       「轮到你走」、棋谱只剩 1.f3 e5、棋盘最后一步高亮回到 e7→e5。
 *   AU3 撤回之后**真的能换一步走**：走 e2-e4 → 棋谱第二行白方是 e4（服务端收下并广播）。
 *   AU4 非规则终局（认输）**没有**「撤回」按钮 —— 和真人局悔棋同一条规矩：
 *       认输 / 和棋 / 超时是人的决定，撤一步改不了它。
 *
 * 用**存档种子 + 真服务端 + 真浏览器**：
 *   - 存档种子摆出「1.f3 e5 之后、轮到玩家走」的人机局（玩家执白，AI 执黑）；
 *   - 浏览器真走 2.g4 → 服务端排期的 AI 真走 Qh4# 把玩家将死（不是摆出来的终局，
 *     走子、AI 应手、终局判定、ai.undo 撤回全走真实链路）；
 *   - 撤回后玩家再走一步，然后点「认输」结束 → 认输终局里没有「撤回」按钮。
 *
 * 判定方式跟项目规矩一致：**进程退出码** + 门禁自己打印的 ❌ 行 + 门禁编号。
 *
 * 用法：
 *   npx tsx scripts/verify-ai-undo.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Browser, type Page, sleep } from './lib/browser';
import { TestServer } from './lib/test-server';

const ROOM_CODE = 'AUMT';
const HUMAN_CLAIM = 'seed-ai-undo-claim-human-0001';

/**
 * 截图目录。变异测试会设 `AI_UNDO_ARTIFACT_DIR` 指到临时目录 ——
 * 否则变异跑会把干净源码的截图覆盖成变异版本的画面（之前踩过）。
 */
const OUT_DIR =
  process.env.AI_UNDO_ARTIFACT_DIR || join(process.cwd(), 'artifacts', 'ai-undo');

interface Verdict {
  ok: boolean;
  label: string;
  detail: string;
}
const results: Verdict[] = [];

function verdict(ok: boolean, label: string, detail: string): void {
  results.push({ ok, label, detail });
  console.log(`${ok ? '✅' : '❌'} ${label}${detail ? ` —— ${detail}` : ''}`);
}

async function step(id: string, label: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    verdict(false, `${id} ${label}`, e instanceof Error ? e.message : String(e));
  }
}

/** 1.f3 e5 的两条走子记录（由 chess.js 生成，重放能还原局面）。 */
const OPENING_MOVES = [
  { from: 'f2', to: 'f3', piece: 'p', color: 'w', san: 'f3', flags: 'n', ts: 1766000000000 },
  { from: 'e7', to: 'e5', piece: 'p', color: 'b', san: 'e5', flags: 'b', ts: 1766000000001 },
];
const AFTER_E5_FEN = 'rnbqkbnr/pppp1ppp/8/4p3/8/5P2/PPPPP1PP/RNBQKBNR w KQkq - 0 2';

/** 造存档：一间「1.f3 e5 之后、轮到玩家走」的人机局（玩家执白，AI 执黑）。 */
function seedArchives(now: number): unknown[] {
  return [
    {
      state: {
        code: ROOM_CODE,
        status: 'playing',
        seats: {
          w: {
            userId: 'seed-ai-undo-human',
            name: '被将死的人',
            color: 'w',
            connected: false,
            isAI: false,
            ready: true,
          },
          b: {
            userId: 'seed-ai-black',
            name: '电脑',
            color: 'b',
            connected: false,
            isAI: true,
            ready: true,
          },
        },
        spectators: [],
        fen: AFTER_E5_FEN,
        moves: OPENING_MOVES,
        resultLocked: false,
        flagged: [],
        inCheck: false,
        clock: {
          wMs: 0,
          bMs: 0,
          incrementMs: 0,
          lastTickAt: now,
          running: false,
          enabled: false,
        },
        chat: [],
        rematchVotes: [],
        // 最弱档：搜索深度最浅、响应最快；一步杀靠短路战术必然找到
        difficulty: 'newbie',
        visibility: 'public',
        createdAt: now,
        updatedAt: now,
      },
      timeControl: 'none',
      claimKeys: { w: HUMAN_CLAIM, b: 'seed-ai-undo-claim-ai-0001' },
    },
  ];
}

interface RoomSnapshot {
  hud: string;
  resultCard: string | null;
  buttons: Array<{ text: string; disabled: boolean }>;
  notation: string[][];
  lastmove: string[];
}

const READ_ROOM = `
(() => {
  const btn = (b) => ({ text: (b.textContent || '').trim(), disabled: !!b.disabled });
  const card = document.querySelector('.result-card');
  return {
    hud: (document.querySelector('.hud-status')?.textContent || '').trim(),
    resultCard: card ? card.textContent.trim() : null,
    buttons: [...document.querySelectorAll('.hud-actions button')].map(btn),
    notation: [...document.querySelectorAll('.notation-card .notation-row')].map((r) =>
      [...r.querySelectorAll('.san')].map((s) => (s.textContent || '').trim()),
    ),
    lastmove: [...document.querySelectorAll('.square.lastmove')].map((sq) => sq.getAttribute('data-square') || ''),
  };
})()
`;

async function readRoom(page: Page): Promise<RoomSnapshot> {
  return page.evaluate<RoomSnapshot>(READ_ROOM);
}

/** 在棋盘上点选走一步：先点起点，再点终点 */
async function clickMove(page: Page, from: string, to: string): Promise<void> {
  await page.evaluate(`
    (() => {
      const f = document.querySelector('[data-square="${from}"]');
      const t = document.querySelector('[data-square="${to}"]');
      if (f && t) { f.click(); setTimeout(() => t.click(), 150); }
      return true;
    })()
  `);
}

async function main(): Promise<void> {
  mkdirSync(OUT_DIR, { recursive: true });
  const dataDir = mkdtempSync(join(tmpdir(), 'lan-chess-ai-undo-'));
  writeFileSync(join(dataDir, 'rooms.json'), JSON.stringify(seedArchives(Date.now()), null, 2));

  let server: TestServer | null = null;
  let browser: Browser | null = null;
  try {
    server = await TestServer.start(dataDir, {
      NEXT_DIST_DIR: process.env.NEXT_DIST_DIR ?? '.next-gate-ai-undo',
    });
    await server.warmUp(`/room/${ROOM_CODE}`);
    console.log(`   · 服务端已起：${server.url}（存档目录 ${dataDir}）`);

    browser = await Browser.launch({ width: 1600, height: 1000 });
    const page = await browser.newPage();

    // 先回大厅写好身份名 + 座位凭证，再进房间（进房会走 room.claim 坐回白方座位）
    await page.navigate(`${server.url}/`);
    await page.waitForExpr(`location.pathname === '/' && document.readyState === 'complete'`, '大厅页加载', 60000);
    await sleep(300);
    await page.evaluate(`
      (() => {
        window.sessionStorage.removeItem('lan-chess.token');
        window.localStorage.setItem('lan-chess.name', '被将死的人');
        window.localStorage.setItem(
          'lan-chess.claim',
          JSON.stringify({ ${JSON.stringify(ROOM_CODE)}: ${JSON.stringify(HUMAN_CLAIM)} }),
        );
        return true;
      })()
    `);
    await page.navigate(`${server.url}/room/${ROOM_CODE}`);
    await page.waitForExpr(
      `location.pathname === '/room/${ROOM_CODE}' &&
       (document.querySelector('.hud-status')?.textContent || '').includes('轮到你走')`,
      '人机对局渲染（轮到你走）',
      60000,
    );
    await sleep(400);

    // 玩家走 2.g4 → AI 应 Qh4# 把玩家将死（真实协议 + 真实 AI 排期）
    await clickMove(page, 'g2', 'g4');
    await page.waitForExpr(
      `(document.querySelector('.hud-status')?.textContent || '').includes('对局已结束') &&
       !!document.querySelector('.result-card') &&
       (document.querySelector('.result-card')?.textContent || '').includes('将死')`,
      'AI 将死玩家（终局结果卡）',
      30000,
    );
    await sleep(500);
    await page.screenshot(join(OUT_DIR, '01-checkmate.png'));

    /* ---------------- AU1：被将死的终局里有可点的「撤回」 ---------------- */
    await step('AU1', '被 AI 将死时 HUD 里有可点的「撤回」按钮', async () => {
      const info = await readRoom(page);
      const undo = info.buttons.find((b) => b.text === '撤回');
      if (!undo) {
        throw new Error(`终局 HUD 里没有「撤回」按钮（按钮：${JSON.stringify(info.buttons)}）`);
      }
      if (undo.disabled) throw new Error('终局里的「撤回」按钮是置灰的');
      if (!(info.resultCard ?? '').includes('将死')) {
        throw new Error(`结果卡不是将死：${JSON.stringify(info.resultCard)}`);
      }
      verdict(
        true,
        'AU1 被 AI 将死时 HUD 里有可点的「撤回」按钮',
        `结果卡「${info.resultCard}」｜按钮：${info.buttons.map((b) => `${b.text}${b.disabled ? '(灰)' : ''}`).join(' / ')}`,
      );
    });

    /* ---------------- AU2：点撤回 → 回到被将死之前 ---------------- */
    await step('AU2', '点「撤回」回到被将死之前（轮到你走 + 棋谱/棋盘退回去）', async () => {
      const clicked = await page.evaluate<boolean>(`
        (() => {
          const btn = [...document.querySelectorAll('.hud-actions button')]
            .find((b) => (b.textContent || '').trim() === '撤回');
          if (!btn) return false;
          btn.click();
          return true;
        })()
      `);
      if (!clicked) throw new Error('点不到「撤回」按钮');
      await page.waitForExpr(
        `!document.querySelector('.result-card') &&
         (document.querySelector('.hud-status')?.textContent || '').includes('轮到你走')`,
        '撤回后回到进行中（轮到你走、结果卡消失）',
        8000,
      );
      await sleep(400);
      const info = await readRoom(page);
      const notationOk = info.notation.length === 1 && info.notation[0][0] === 'f3' && info.notation[0][1] === 'e5';
      const lastmoveOk = info.lastmove.length === 2 && info.lastmove.includes('e7') && info.lastmove.includes('e5');
      if (!notationOk) {
        throw new Error(`棋谱没有退回 1.f3 e5：${JSON.stringify(info.notation)}`);
      }
      if (!lastmoveOk) {
        throw new Error(`棋盘最后一步高亮不是 e7→e5：${JSON.stringify(info.lastmove)}`);
      }
      if (!info.hud.includes('轮到你走')) {
        throw new Error(`状态不是「轮到你走」：${JSON.stringify(info.hud)}`);
      }
      await page.screenshot(join(OUT_DIR, '02-after-undo.png'));
      verdict(
        true,
        'AU2 点「撤回」回到被将死之前（轮到你走 + 棋谱/棋盘退回去）',
        `状态「${info.hud}」｜棋谱 ${JSON.stringify(info.notation)}｜最后一步高亮 ${info.lastmove.join(',')}`,
      );
    });

    /* ---------------- AU3：撤回之后能换一步走 ---------------- */
    await step('AU3', '撤回之后能换一步走（e2→e4 被服务端收下并显示）', async () => {
      await clickMove(page, 'e2', 'e4');
      await page.waitForExpr(
        `(() => {
          const rows = [...document.querySelectorAll('.notation-card .notation-row')];
          if (rows.length < 2) return false;
          const white = rows[1].querySelector('.san');
          return (white?.textContent || '').trim() === 'e4';
        })()`,
        '换走 e2-e4 后棋谱第二行白方是 e4',
        8000,
      );
      const info = await readRoom(page);
      verdict(
        true,
        'AU3 撤回之后能换一步走（e2→e4 被服务端收下并显示）',
        `棋谱 ${JSON.stringify(info.notation)}`,
      );
    });

    /* ---------------- AU4：认输终局没有「撤回」按钮 ---------------- */
    await step('AU4', '认输终局没有「撤回」按钮（只有规则终局才能撤）', async () => {
      const opened = await page.evaluate<boolean>(`
        (() => {
          const btn = [...document.querySelectorAll('.hud-actions button')]
            .find((b) => (b.textContent || '').trim() === '认输');
          if (!btn) return false;
          btn.click();
          return true;
        })()
      `);
      if (!opened) throw new Error('点不到「认输」按钮');
      await page.waitForExpr(`!!document.querySelector('.side-prompt[data-prompt="resign"]')`, '认输二次确认浮层', 10000);
      await page.evaluate(`
        (() => {
          const el = document.querySelector('.side-prompt[data-prompt="resign"]');
          const btn = [...(el?.querySelectorAll('button') ?? [])]
            .find((b) => (b.textContent || '').trim() === '确认认输');
          if (btn) btn.click();
          return true;
        })()
      `);
      await page.waitForExpr(
        `(document.querySelector('.hud-status')?.textContent || '').includes('对局已结束') &&
         (document.querySelector('.result-card')?.textContent || '').includes('认输')`,
        '认输终结对局',
        8000,
      );
      await sleep(500);
      await page.screenshot(join(OUT_DIR, '03-resign.png'));
      const info = await readRoom(page);
      if (info.buttons.some((b) => b.text === '撤回')) {
        throw new Error(`认输终局里不该有「撤回」按钮（按钮：${JSON.stringify(info.buttons)}）`);
      }
      if (!info.buttons.some((b) => b.text === '复盘')) {
        throw new Error('认输终局里应保留「复盘」按钮');
      }
      verdict(
        true,
        'AU4 认输终局没有「撤回」按钮（只有规则终局才能撤）',
        `结果卡「${info.resultCard}」｜按钮：${info.buttons.map((b) => b.text).join(' / ')}`,
      );
    });

    /* ---------------- 汇总 ---------------- */
    console.log('');
    const failed = results.filter((r) => !r.ok);
    console.log('─'.repeat(56));
    if (failed.length === 0) {
      console.log(`✅ 全部 ${results.length} 项通过`);
      console.log(`截图：${OUT_DIR}`);
    } else {
      console.log(`❌ ${failed.length}/${results.length} 项失败：`);
      for (const f of failed) console.log(`   · ${f.label} —— ${f.detail}`);
      process.exitCode = 1;
    }
  } finally {
    await browser?.close();
    await server?.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`❌ ${(err as Error).message}`);
  process.exit(1);
});
