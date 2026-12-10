/**
 * **「棋谱导入」门禁** —— `scripts/verify-pgn-import.ts`
 *
 * ## 这套门禁在验什么
 *
 * 需求：**「增加一个可以导入棋谱的能力，导入后复用复盘的能力 ——
 * 可以上一步下一步，也可以自己下，自己下了还能还原。」**
 *
 * | 编号 | 验什么 |
 * |------|--------|
 * | P1 | 页面开着，有粘贴框 / 导入按钮 / 棋盘 |
 * | P2 | 粘一份 PGN 导入 → 棋盘是**起始局面**，棋谱列出了全部着法 |
 * | P3 | 「上一步 / 下一步」沿**棋谱**走 |
 * | P4 | 点棋谱里的某一手 → 棋盘跳到那一手 |
 * | P5 | 「还原」回到**起始局面**（且「上一步」置灰） |
 * | P6 | 复盘里能走**不是走子方**的子（自由走棋） |
 * | P7 | 自由走棋后步进键藏起来；「还原」回到自由走棋之前，步进键回来 |
 * | P8 | 非法棋谱 → **报错留在输入框下面**（不静默导半盘） |
 * | P9 | 带 `[FEN]` 的残局棋谱 → 起始局面就是那个 FEN（不是标准开局） |
 * | P10 | 换一份**手数相同**的棋谱 → 棋盘换成新的那盘（不是上一盘） |
 *
 * ## 判定方式
 *
 * 进程退出码 + 门禁自己打印的 ❌ 行（必须带编号 P1~P10）。
 * 变异脚本靠「❌ 行里含编号」判定「这条被抓到了」。
 *
 * ## 为什么自己起服务端
 *
 * 跟 `verify-replay` 一样：起一个**隔离**的 dev 服务（随机端口 + 隔离存档 + 隔离构建目录），
 * 不碰用户正在跑的服务与生产构建。
 *
 * 用法：
 *   npx tsx scripts/verify-pgn-import.ts [--group=parse,replay]
 *
 * 零新增依赖：复用项目已有的 ws / chess.js；Chromium 用本机 Playwright 浏览器缓存
 * （可用环境变量 CHROMIUM_PATH 覆盖）。
 */
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Chess } from 'chess.js';
import { Browser, Page, sleep } from './lib/browser';
import { TestServer } from './lib/test-server';
import { makeGateFilter, parseGroupFilter } from './lib/gate-groups';
import { IMPORT_GROUPS } from './lib/import-groups';

/* ------------------------------------------------------------------ */
/* 参数                                                                */
/* ------------------------------------------------------------------ */
const selectedGroups = parseGroupFilter(IMPORT_GROUPS, process.argv.slice(2));
const gateFilter = makeGateFilter(IMPORT_GROUPS, selectedGroups);

/** 门禁自己起的服务（main 里赋值） */
let APP_URL = '';

const OUT_DIR = join(process.cwd(), 'artifacts', 'pgn-import');
const VIEW_W = 1500;
const VIEW_H = 950;

/*
 * 构建目录**隔离** —— 门禁起的是 dev 模式的 Next，它启动时会先清空 distDir。
 * 不隔离的话，跑一次门禁用户的 `npm start` 生产构建就没了。
 */
process.env.NEXT_DIST_DIR = process.env.NEXT_DIST_DIR ?? '.next-gate-import';

/* ------------------------------------------------------------------ */
/* 棋谱（门禁用的素材）                                                */
/* ------------------------------------------------------------------ */

/** 一盘普通的棋（西班牙开局，9 回合 = 17 手） */
const PGN_RUY = `[Event "Gate"]
[White "球球"]
[Black "电脑"]

1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 6. Re1 b5 7. Bb3 d6 8. c3 O-O 9. h3`;

/**
 * 另一盘**手数相同**（也是 17 手）的棋。
 *
 * 手数相同是故意的：复盘靠「手数 + 末手时间戳」判断「棋谱换了没有」，
 * 两份手数相同的棋谱如果没别的区分，就会被当成同一份 —— 这一条门禁守的就是它。
 */
const PGN_QUEEN =
  '1. d4 d5 2. c4 e6 3. Nc3 Nf6 4. Bg5 Be7 5. e3 O-O 6. Nf3 h6 7. Bxf6 Bxf6 8. cxd5 exd5 9. Qc2';

/** 一盘带 [FEN] 的残局（起始局面不是标准开局） */
const PGN_FEN = `[SetUp "1"]
[FEN "8/8/8/4k3/8/8/4P3/4K3 w - - 0 1"]

1. e4 Kd4 2. Kd2`;

/**
 * 一盘**带变着**的棋谱。
 *
 * 变着 `( … )` 是「对手如果那么走」的假设 —— **整段丢掉**，只导主线（17 手）。
 */
const PGN_WITH_VARIATION =
  '1. e4 e5 2. Nf3 Nc6 (2... Nf6 3. Nxe5 d6) 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 6. Re1 b5 7. Bb3 d6 8. c3 O-O 9. h3';

/** 非法着法（第三手瞎走） */
const PGN_BAD = '1. e4 e5 2. Qxz9';

/* ------------------------------------------------------------------ */
/* 局面比对                                                            */
/* ------------------------------------------------------------------ */

/** 棋子的类型代号（与 DOM 里 aria-label 对应） */
const PIECE_BY_CN: Record<string, string> = {
  兵: 'p',
  马: 'n',
  象: 'b',
  车: 'r',
  后: 'q',
  王: 'k',
};

/**
 * 把一个局面算成「每格一枚什么子」的**规范字符串**。
 *
 * 格式：`a1wp b1wn …`（按格名排序）—— 排序是为了让两个局面能直接比字符串。
 */
function boardFromFen(fen: string): string {
  const game = new Chess(fen);
  const out: string[] = [];
  for (const row of game.board()) {
    for (const cell of row) {
      if (!cell) continue;
      out.push(`${cell.square}${cell.color === 'w' ? 'w' : 'b'}${cell.type}`);
    }
  }
  return out.sort().join(' ');
}

/** 从**页面 DOM** 里重建棋盘（棋子 div 的 left/top + SVG 的 aria-label） */
async function readBoard(page: Page): Promise<string> {
  return page.evaluate<string>(`(() => {
    const files = [...document.querySelectorAll('.board2d .coord.file')].map((e) => (e.textContent || '').trim());
    const white = files[0] === 'a';
    const byCn = ${JSON.stringify(PIECE_BY_CN)};
    const out = [];
    for (const el of document.querySelectorAll('.board2d .piece-layer .piece')) {
      const left = parseFloat(el.style.left || '0');
      const top = parseFloat(el.style.top || '0');
      const col = Math.round(left / 12.5);
      const row = Math.round(top / 12.5);
      const label = (el.querySelector('svg')?.getAttribute('aria-label') || '').trim();
      const m = /^(白方|黑方)(兵|马|象|车|后|王)$/.exec(label);
      if (!m) continue;
      const color = m[1] === '白方' ? 'w' : 'b';
      const file = white ? col : 7 - col;
      const rank = white ? 8 - row : row + 1;
      out.push(String.fromCharCode(97 + file) + rank + color + byCn[m[2]]);
    }
    return out.sort().join(' ');
  })()`);
}

/** 等棋盘变成期望的局面 */
async function waitBoard(
  page: Page,
  expected: string,
  label: string,
  timeoutMs = 15000,
): Promise<void> {
  const start = Date.now();
  let last = '';
  while (Date.now() - start < timeoutMs) {
    last = await readBoard(page);
    if (last === expected) return;
    await sleep(150);
  }
  throw new Error(`等待「${label}」超时。棋盘=${last}｜期望=${expected}`);
}

/** 走 n 手之后的局面（用 chess.js 算期望值） */
function fenAfter(pgn: string, n: number): string {
  const game = new Chess();
  // 从正文里取出着法（绕开 PGN 头标签）
  const sans = pgn
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\d+\.+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((s) => /^[A-Za-z]/.test(s));
  for (let i = 0; i < n && i < sans.length; i += 1) game.move(sans[i]);
  return game.fen();
}

/**
 * **自由走棋**之后的期望局面。
 *
 * 复盘里「不是走子方」的子也能走 —— 算期望值时必须**用同一条规则**：
 * 先把走子方翻过来，再走这一步（否则算出来的是「正常对局」的着法，
 * 而正常对局里那步根本不合法）。
 */
function fenAfterFreeMove(from: string, to: string): string {
  const parts = new Chess().fen().split(' ');
  parts[1] = 'b'; // 翻成黑方走子（清掉吃过路兵格）
  parts[3] = '-';
  const game = new Chess(parts.join(' '));
  game.move({ from, to });
  return game.fen();
}

/* ------------------------------------------------------------------ */
/* 页面操作                                                            */
/* ------------------------------------------------------------------ */

/** 粘一段棋谱并点「导入」 */
async function importPgn(page: Page, pgn: string): Promise<void> {
  await page.fillTextarea('#pgn-input', pgn);
  await page.clickText('button', '导入', '「导入」按钮');
  await sleep(500);
}

/** 点控制条上的某个按钮（还原 / 上一步 / 下一步） */
async function clickControl(page: Page, text: string): Promise<void> {
  const ok = await page.evaluate<boolean>(`(() => {
    const el = [...document.querySelectorAll('.import-controls button')]
      .find((b) => (b.textContent || '').trim() === ${JSON.stringify(text)});
    if (!el) return false;
    el.click();
    return true;
  })()`);
  if (!ok) throw new Error(`点不到控制按钮「${text}」`);
  await sleep(350);
}

/** 控制按钮存不存在（步进键在自由走棋后要**藏起来**） */
async function hasControl(page: Page, text: string): Promise<boolean> {
  return page.evaluate<boolean>(`(() => {
    const el = [...document.querySelectorAll('.import-controls button')]
      .find((b) => (b.textContent || '').trim() === ${JSON.stringify(text)});
    return !!el;
  })()`);
}

/** 控制按钮是不是禁用 */
async function controlDisabled(page: Page, text: string): Promise<boolean> {
  return page.evaluate<boolean>(`(() => {
    const el = [...document.querySelectorAll('.import-controls button')]
      .find((b) => (b.textContent || '').trim() === ${JSON.stringify(text)});
    return el ? !!el.disabled : false;
  })()`);
}

/** 点棋谱里的某一手（按 SAN 文字找） */
async function clickNotation(page: Page, san: string): Promise<void> {
  const ok = await page.evaluate<boolean>(`(() => {
    const el = [...document.querySelectorAll('.import-notation .san-btn')]
      .find((b) => (b.textContent || '').trim() === ${JSON.stringify(san)} && !b.disabled);
    if (!el) return false;
    el.click();
    return true;
  })()`);
  if (!ok) throw new Error(`点不到棋谱里的「${san}」`);
  await sleep(350);
}

/** 点一个格子 */
async function clickSquare(page: Page, square: string): Promise<void> {
  const ok = await page.evaluate<boolean>(`(() => {
    const el = document.querySelector('.board2d [data-square="${square}"]');
    if (!el) return false;
    el.click();
    return true;
  })()`);
  if (!ok) throw new Error(`点不到格子 ${square}`);
  await sleep(150);
}

/** 走一步棋（点起点 → 点终点） */
async function playMove(page: Page, from: string, to: string): Promise<void> {
  await clickSquare(page, from);
  await clickSquare(page, to);
}

/** 页面上的手数读数（「3 / 18」这种） */
async function moveCounter(page: Page): Promise<string> {
  return page.evaluate<string>(`(() => {
    const rows = [...document.querySelectorAll('.import-col-right .practice-readout')];
    const row = rows.find((r) => (r.querySelector('.practice-readout-label')?.textContent || '').trim() === '手数');
    return (row?.querySelector('.practice-readout-value')?.textContent || '').trim();
  })()`);
}

/** 输入框下面的错误文字 */
async function errorText(page: Page): Promise<string> {
  return page.evaluate<string>(
    `((document.querySelector('#pgn-error') || {}).textContent || '').trim()`,
  );
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */
interface Result {
  label: string;
  ok: boolean;
  detail: string;
}
const results: Result[] = [];

function verdict(ok: boolean, label: string, detail: string): void {
  results.push({ label, ok, detail });
  if (ok) {
    console.log(`✅ ${label}`);
    console.log(`   ${detail}`);
  } else {
    console.log(`❌ ${label}`);
    console.log(`   ${detail}`);
  }
}

/** 每条门禁的标题（编号 → 说明） */
const GATE_TITLES: Record<string, string> = {
  P1: '页面开着，有粘贴框 / 导入按钮 / 棋盘',
  P2: '粘一份 PGN 导入 → 棋盘是起始局面，棋谱列出全部着法',
  P3: '「上一步 / 下一步」沿棋谱走',
  P4: '点棋谱里的某一手 → 棋盘跳到那一手',
  P5: '「还原」回到起始局面（且「上一步」置灰）',
  P6: '复盘里能走「不是走子方」的子（自由走棋）',
  P7: '自由走棋后步进键藏起来；「还原」回到自由走棋之前且步进键回来',
  P8: '非法棋谱 → 报错留在输入框下面',
  P9: '带 [FEN] 的残局棋谱 → 起始局面就是那个 FEN',
  P10: '换一份手数相同的棋谱 → 棋盘换成新的那盘',
  P11: '带变着的棋谱 → 只取主线（变着整段丢掉）',
};

/** 门禁的完整标题（带编号） */
function labelOf(id: string): string {
  return `${id} ${GATE_TITLES[id] ?? ''}`.trim();
}

/**
 * 跑一条门禁。
 *
 * 门禁自己抛错时按**它自己的编号**记红（不然变异脚本找不到编号 → 假绿）。
 */
async function step(id: string, fn: () => Promise<void>): Promise<void> {
  if (!gateFilter(id)) return;
  try {
    await fn();
  } catch (err) {
    verdict(
      false,
      labelOf(id),
      `门禁执行失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function shot(page: Page, name: string): Promise<void> {
  try {
    mkdirSync(OUT_DIR, { recursive: true });
    await page.screenshot(join(OUT_DIR, `${name}.png`));
  } catch {
    /* 截图失败不影响判定 */
  }
}

async function main(): Promise<void> {
  mkdirSync(OUT_DIR, { recursive: true });
  const dataDir = mkdtempSync(join(tmpdir(), 'lan-chess-import-'));

  let server: TestServer | null = null;
  let browser: Browser | null = null;
  try {
    server = await TestServer.start(dataDir);
    APP_URL = server.url;
    browser = await Browser.launch({ width: VIEW_W, height: VIEW_H });
  } catch (err) {
    verdict(
      false,
      'P0 门禁脚本自身出错（前置步骤失败）',
      `起服务/起浏览器失败：${err instanceof Error ? err.message : String(err)}`,
    );
    await server?.stop();
    await browser?.close();
    rmSync(dataDir, { recursive: true, force: true });
    process.exit(1);
  }
  console.log(`门禁服务已起：${APP_URL}`);

  let page!: Page;
  try {
    /* ---------------- 准备：打开导入页 ---------------- */
    page = await browser.newPage();
    await page.navigate(`${APP_URL}/import`);
    await page.waitForExpr(`!!document.querySelector('.board2d')`, '棋盘出现', 40000);
    await sleep(600);

    /* ---------------- P1：页面开着 ---------------- */
    await step('P1', async () => {
      const hasTextarea = await page.evaluate<boolean>(
        `!!document.querySelector('#pgn-input')`,
      );
      const hasImport = await page.evaluate<boolean>(
        `[...document.querySelectorAll('button')].some((b) => (b.textContent || '').trim() === '导入')`,
      );
      const hasBoard = await page.evaluate<boolean>(`!!document.querySelector('.board2d')`);
      if (!hasTextarea || !hasImport || !hasBoard) {
        throw new Error(
          `页面缺东西：粘贴框=${hasTextarea} 导入按钮=${hasImport} 棋盘=${hasBoard}`,
        );
      }
      verdict(true, labelOf('P1'), '粘贴框 / 导入按钮 / 棋盘 都在');
    });

    /* ---------------- P2：导入一份 PGN ---------------- */
    await step('P2', async () => {
      await importPgn(page, PGN_RUY);
      const startBoard = boardFromFen(new Chess().fen());
      await waitBoard(page, startBoard, '导入后的起始局面');
      const rows = await page.evaluate<number>(
        `document.querySelectorAll('.import-notation .notation-row').length`,
      );
      const counter = await moveCounter(page);
      if (rows !== 9) throw new Error(`棋谱列出 ${rows} 行（应为 9 回合）`);
      if (counter !== '0 / 17') throw new Error(`手数读数是「${counter}」（应为 0 / 17）`);
      verdict(true, labelOf('P2'), `导入成功：9 回合 17 手，棋盘停在起始局面，手数 ${counter}`);
      await shot(page, 'p2-imported');
    });

    /* ---------------- P3：上一步 / 下一步 ---------------- */
    await step('P3', async () => {
      await clickControl(page, '下一步');
      await waitBoard(page, boardFromFen(fenAfter(PGN_RUY, 1)), '第 1 手之后');
      await clickControl(page, '下一步');
      await waitBoard(page, boardFromFen(fenAfter(PGN_RUY, 2)), '第 2 手之后');
      await clickControl(page, '上一步');
      await waitBoard(page, boardFromFen(fenAfter(PGN_RUY, 1)), '退回第 1 手');
      const counter = await moveCounter(page);
      if (counter !== '1 / 17') throw new Error(`手数读数是「${counter}」（应为 1 / 17）`);
      verdict(true, labelOf('P3'), `沿棋谱前后走正常，手数 ${counter}`);
    });

    /* ---------------- P4：点棋谱跳到那一手 ---------------- */
    await step('P4', async () => {
      await clickNotation(page, 'O-O');
      // 西班牙开局里白方的 O-O 是第 9 手（1.e4 e5 2.Nf3 Nc6 3.Bb5 a6 4.Ba4 Nf6 5.O-O）
      await waitBoard(page, boardFromFen(fenAfter(PGN_RUY, 9)), '跳到 O-O 那手');
      const counter = await moveCounter(page);
      if (counter !== '9 / 17') throw new Error(`手数读数是「${counter}」（应为 9 / 17）`);
      verdict(true, labelOf('P4'), `点棋谱里的 O-O → 跳到第 9 手，手数 ${counter}`);
    });

    /* ---------------- P5：还原回起始局面 ---------------- */
    await step('P5', async () => {
      await clickControl(page, '还原');
      await waitBoard(page, boardFromFen(new Chess().fen()), '还原后的起始局面');
      const prevDisabled = await controlDisabled(page, '上一步');
      const counter = await moveCounter(page);
      if (!prevDisabled) throw new Error('还原后「上一步」没有置灰');
      if (counter !== '0 / 17') throw new Error(`手数读数是「${counter}」（应为 0 / 17）`);
      verdict(true, labelOf('P5'), '还原回起始局面，「上一步」置灰');
    });

    /* ---------------- P6：自由走棋（走不是走子方的子） ---------------- */
    await step('P6', async () => {
      // 起始局面轮到白方 —— 让**黑方**的马 b8 走 c6
      await playMove(page, 'b8', 'c6');
      const expected = boardFromFen(fenAfterFreeMove('b8', 'c6'));
      await waitBoard(page, expected, '黑方马走到 c6 之后');
      verdict(true, labelOf('P6'), '走「不是走子方」的黑马也算合法');
      await shot(page, 'p6-free-move');
    });

    /* ---------------- P7：自由走棋后步进键藏起来；还原能出去 ---------------- */
    await step('P7', async () => {
      const hasPrev = await hasControl(page, '上一步');
      const hasNext = await hasControl(page, '下一步');
      if (hasPrev || hasNext) {
        throw new Error(`自由走棋后步进键还在（上一步=${hasPrev} 下一步=${hasNext}）`);
      }
      await clickControl(page, '还原');
      await waitBoard(page, boardFromFen(new Chess().fen()), '还原回自由走棋之前');
      const backPrev = await hasControl(page, '上一步');
      const backNext = await hasControl(page, '下一步');
      if (!backPrev || !backNext) {
        throw new Error(`还原后步进键没回来（上一步=${backPrev} 下一步=${backNext}）`);
      }
      verdict(true, labelOf('P7'), '自由走棋后步进键藏起来；还原后回到原局面且步进键回来');
    });

    /* ---------------- P8：非法棋谱报错 ---------------- */
    await step('P8', async () => {
      await importPgn(page, PGN_BAD);
      const err = await errorText(page);
      if (!err) throw new Error('非法棋谱没有报错（静默导入了半盘？）');
      if (!err.includes('不是合法着法')) {
        throw new Error(`报错没说清哪里错：「${err}」`);
      }
      // 棋盘不能变（还是上一盘的起始局面）
      await waitBoard(page, boardFromFen(new Chess().fen()), '出错后棋盘没变');
      verdict(true, labelOf('P8'), `报错留在输入框下面：「${err}」`);
      await shot(page, 'p8-bad-pgn');
    });

    /* ---------------- P9：带 [FEN] 的残局棋谱 ---------------- */
    await step('P9', async () => {
      await importPgn(page, PGN_FEN);
      const startFen = '8/8/8/4k3/8/8/4P3/4K3 w - - 0 1';
      await waitBoard(page, boardFromFen(startFen), '残局棋谱的起始局面');
      const counter = await moveCounter(page);
      if (counter !== '0 / 3') throw new Error(`手数读数是「${counter}」（应为 0 / 3）`);
      verdict(true, labelOf('P9'), '起始局面用的是棋谱里的 FEN（不是标准开局）');
    });

    /* ---------------- P10：换一份手数相同的棋谱 ---------------- */
    await step('P10', async () => {
      // 先导 17 手的「后翼弃兵」
      await importPgn(page, PGN_QUEEN);
      await clickControl(page, '下一步');
      await waitBoard(page, boardFromFen(fenAfter(PGN_QUEEN, 1)), '后翼弃兵的第 1 手');
      // 再导**手数一样**的另一盘 —— 局面必须跟着换（不能沿用上一盘）
      await importPgn(page, PGN_RUY);
      await clickControl(page, '下一步');
      await waitBoard(page, boardFromFen(fenAfter(PGN_RUY, 1)), '西班牙开局的第 1 手');
      const counter = await moveCounter(page);
      if (counter !== '1 / 17') throw new Error(`手数读数是「${counter}」（应为 1 / 17）`);
      verdict(true, labelOf('P10'), '换棋谱后棋盘跟着换（没沿用上一盘的局面）');
    });

    /* ---------------- P11：带变着的棋谱 → 只取主线 ---------------- */
    await step('P11', async () => {
      await importPgn(page, PGN_WITH_VARIATION);
      const counter = await moveCounter(page);
      if (counter !== '0 / 17') {
        throw new Error(`手数读数是「${counter}」（应为 0 / 17 —— 变着里的着法不算）`);
      }
      const rows = await page.evaluate<number>(
        `document.querySelectorAll('.import-notation .notation-row').length`,
      );
      if (rows !== 9) throw new Error(`棋谱列出 ${rows} 行（应为 9 回合）`);
      verdict(true, labelOf('P11'), '变着整段丢掉，只导主线 17 手');
    });
  } catch (err) {
    verdict(
      false,
      'P0 门禁脚本自身出错（主流程抛错）',
      err instanceof Error ? err.message : String(err),
    );
  } finally {
    await page?.close().catch(() => {});
    await browser?.close();
    await server?.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }

  /* ---------------- 汇总 ---------------- */
  const failed = results.filter((r) => !r.ok);
  console.log(`\n合计 ${results.length} 条，红 ${failed.length} 条。`);
  if (failed.length > 0) {
    for (const f of failed) console.log(`❌ ${f.label}`);
    process.exit(1);
  }
  process.exit(0);
}

void main();
