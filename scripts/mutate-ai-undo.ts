/**
 * 变异测试 —— 确认「人机局被将死之后也能撤回」的守卫真的会红。
 *
 * 改回 bug → 跑对应守卫 → 用**进程退出码** + 门禁自己的 ❌ 行判定。
 * 不 grep 测试框架文本（换框架就失效）。
 *
 * 变异清单：
 *   M1 服务端把规则终局挡回去（终局一律不能撤）→ 单测 tests/room-manager.test.ts
 *   M2 撤回之后房间状态不回到 playing（棋盘退了，对局还停在 finished）→ 单测
 *   M3 ws-hub 又加回「对局不在进行中」的拦截 → 浏览器 AU2
 *   M4 终局里不渲染「撤回」按钮 → 浏览器 AU1
 *   M5 「撤回」按钮不再只给规则终局（认输终局也冒出来）→ 浏览器 AU4
 *   M6 撤回少撤玩家那一步（只撤 AI 的应手）→ 单测
 *
 * 用法：
 *   npx tsx scripts/mutate-ai-undo.ts [--filter=片段] [--dry]
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = process.cwd();
const FILTER = process.argv.find((a) => a.startsWith('--filter='))?.slice('--filter='.length) ?? '';
const DRY = process.argv.includes('--dry');

interface Mutation {
  name: string;
  file: string;
  from: string;
  to: string;
  guard: 'unit' | 'browser';
  /** unit：测试文件；browser：期望变红的门禁编号（AU1~AU4） */
  expect: string;
}

const MUTATIONS: Mutation[] = [
  {
    name: 'M1 服务端又挡住规则终局（被将死后撤回被拒）',
    file: 'src/server/room-manager.ts',
    from: `    // 终局：只有「棋盘规则」判出来的终局能撤（与 offerTakeback 共用 isRuleEnd）
    if (room.status !== 'playing' && !isRuleEnd(room.result?.reason)) {
      return { ok: false, message: '对局已经结束，不能撤回' };
    }`,
    to: `    if (room.status !== 'playing') {
      return { ok: false, message: '对局已经结束，不能撤回' };
    }`,
    guard: 'unit',
    expect: 'tests/room-manager.test.ts',
  },
  {
    name: 'M2 撤回之后房间状态没回到 playing（对局还停在 finished）',
    file: 'src/server/room-manager.ts',
    from: `    } else {
      room.status = 'playing';
      if (!room.resultLocked) room.result = undefined;
      this.syncClockRunning(room);
    }
    return { ok: true, undone };`,
    to: `    } else {
      if (!room.resultLocked) room.result = undefined;
      this.syncClockRunning(room);
    }
    return { ok: true, undone };`,
    guard: 'unit',
    expect: 'tests/room-manager.test.ts',
  },
  {
    name: 'M3 ws-hub 又加回「对局不在进行中」的拦截（终局发 ai.undo 被挡）',
    file: 'src/server/ws-hub.ts',
    from: `    /*
     * 结束状态的判定交给 \`undoAiMove\`（和真人局悔棋共用 \`isRuleEnd\`）：
     * 规则终局（被将死等）能撤，认输 / 和棋 / 超时不能撤。
     * 不在这里另写一份 —— 两处各判一次迟早会漂移。
     */
    const result = this.rooms.undoAiMove(room, seat.color);`,
    to: `    if (room.status !== 'playing') {
      this.send(client, { t: 'toast', kind: 'error', message: '对局不在进行中' });
      return;
    }
    const result = this.rooms.undoAiMove(room, seat.color);`,
    guard: 'browser',
    expect: 'AU2',
  },
  {
    name: 'M4 终局里不渲染「撤回」按钮（被将死后按钮消失）',
    file: 'src/app/room/[code]/page.tsx',
    from: `                    {isAiGame && canUndo && aiUndoButton}`,
    to: `                    {isAiGame && canUndo && null}`,
    guard: 'browser',
    expect: 'AU1',
  },
  {
    name: 'M5 认输终局也冒出「撤回」按钮（不再只给规则终局）',
    file: 'src/app/room/[code]/page.tsx',
    from: `  const canUndo = (roomState?.moves.length ?? 0) > 0 && endAllowsTakeback;`,
    to: `  const canUndo = (roomState?.moves.length ?? 0) > 0;`,
    guard: 'browser',
    expect: 'AU4',
  },
  {
    name: 'M6 撤回少撤了玩家那一步（只撤 AI 的应手）',
    file: 'src/server/room-manager.ts',
    from: `    // 玩家没有棋了 → 还能把 AI 的开局也撤掉，一路回到开局
    const cut = idx >= 0 ? idx : 0;`,
    to: `    const cut = idx >= 0 ? idx + 1 : 0;`,
    guard: 'unit',
    expect: 'tests/room-manager.test.ts',
  },
];

const RUN = FILTER ? MUTATIONS.filter((m) => m.name.includes(FILTER)) : MUTATIONS;
if (RUN.length === 0) {
  console.error(`❌ 没有名字里含「${FILTER}」的变异`);
  process.exit(1);
}

function pairs(m: Mutation): Array<{ from: string; to: string }> {
  return [{ from: m.from, to: m.to }];
}

function applyAll(original: string, m: Mutation): string | null {
  let probe = original;
  for (const e of pairs(m)) {
    const hits = probe.split(e.from).length - 1;
    if (hits !== 1) return null;
    probe = probe.replace(e.from, e.to);
  }
  return probe === original ? null : probe;
}

if (DRY) {
  let bad = 0;
  for (const m of RUN) {
    const src = readFileSync(join(ROOT, m.file), 'utf8');
    if (applyAll(src, m) === null) {
      bad += 1;
      console.error(`❌ 变异「${m.name}」的目标串在 ${m.file} 里没命中恰好 1 次（或改完没变）`);
    } else {
      console.log(`✅ 命中：${m.name}`);
    }
  }
  console.log(`\n共 ${RUN.length} 条变异，${bad} 条目标串不对`);
  process.exit(bad === 0 ? 0 : 1);
}

function sh(
  cmd: string,
  args: string[],
  { timeout = 300000, env }: { timeout?: number; env?: NodeJS.ProcessEnv } = {},
): { code: number; out: string } {
  const r = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout,
    env: env ?? process.env,
  });
  return { code: r.status ?? -1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

function runUnitGuard(file: string): { code: number; out: string } {
  return sh('npx', ['vitest', 'run', file]);
}

function runBrowserGuard(): { code: number; out: string } {
  // 变异版本的截图写到临时目录，别覆盖 artifacts/ai-undo 里干净源码的画面
  return sh('npx', ['tsx', 'scripts/verify-ai-undo.ts'], {
    env: {
      ...process.env,
      AI_UNDO_ARTIFACT_DIR: join(tmpdir(), 'lan-chess-ai-undo-mutate-artifacts'),
    },
  });
}

function gateRed(out: string, expect: string): boolean {
  const re = new RegExp(`❌\\s*${expect.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![0-9A-Za-z])`);
  return out.split('\n').some((l) => re.test(l));
}

async function main(): Promise<void> {
  console.log('变异测试：人机局终局撤回（verify-ai-undo + room-manager 单测）\n');

  // 记下所有会动到的文件原内容；任何情况下都要逐字节还原
  const originals = new Map<string, string>();
  for (const m of MUTATIONS) {
    const p = join(ROOT, m.file);
    if (!originals.has(p)) originals.set(p, readFileSync(p, 'utf8'));
  }

  let caught = 0;
  let missed = 0;

  try {
    // 基线：只在本次确实有对应守卫时跑
    if (RUN.some((m) => m.guard === 'unit')) {
      console.log('基线：单元测试（未变异）…');
      const base = runUnitGuard('tests/room-manager.test.ts');
      if (base.code !== 0) {
        console.error('\n❌ 基线单元测试就不通过，先把改动本身修好再谈变异。');
        console.error(base.out.slice(-2000));
        process.exit(1);
      }
      console.log('   ✅ 单元测试通过');
    }
    if (RUN.some((m) => m.guard === 'browser')) {
      console.log('基线：浏览器门禁（未变异）…');
      const base = runBrowserGuard();
      if (base.code !== 0) {
        console.error('\n❌ 基线浏览器门禁就不通过，先把改动本身修好再谈变异。');
        console.error(base.out.slice(-2000));
        process.exit(1);
      }
      console.log('   ✅ 浏览器门禁通过');
    }

    for (const m of RUN) {
      const path = join(ROOT, m.file);
      const original = readFileSync(path, 'utf8');
      const mutated = applyAll(original, m);
      if (mutated === null) {
        console.log(`\n❌ ${m.name}\n   ⚠️ 变异没有生效（目标串没命中恰好 1 次）—— 守卫可能是假绿`);
        missed += 1;
        continue;
      }
      writeFileSync(path, mutated, 'utf8');
      let result: { code: number; out: string };
      try {
        result = m.guard === 'unit' ? runUnitGuard(m.expect) : runBrowserGuard();
      } finally {
        // 每条变异跑完立刻还原，下一个变异从干净状态开始
        writeFileSync(path, original, 'utf8');
      }

      const ok =
        m.guard === 'unit'
          ? result.code !== 0
          : result.code !== 0 && gateRed(result.out, m.expect);
      if (ok) {
        caught += 1;
        const failed =
          m.guard === 'unit'
            ? result.out
                .split('\n')
                .filter((l) => l.includes('×') || l.includes('FAIL') || l.includes('AssertionError'))
                .slice(0, 4)
            : result.out.split('\n').filter((l) => l.includes('❌')).slice(0, 4);
        console.log(`\n✅ 抓到了  ${m.name}  [退出码 ${result.code}]`);
        for (const l of failed) console.log(`              ${l.trim()}`);
      } else {
        missed += 1;
        console.log(
          `\n❌ 没抓到  ${m.name}  [退出码 ${result.code}｜期望「${m.expect}」${m.guard === 'browser' ? '变红' : '失败'}] —— 守卫是假绿`,
        );
        if (m.guard === 'browser') console.log(result.out.slice(-1500));
      }
    }
  } finally {
    // 无论成败都必须还原，并核对逐字节一致
    for (const [p, content] of originals) {
      writeFileSync(p, content, 'utf8');
    }
    for (const [p, content] of originals) {
      if (readFileSync(p, 'utf8') !== content) {
        console.error(`\n❌ 还原失败：${p} 与原始内容不一致，请检查！`);
        process.exit(1);
      }
    }
  }

  console.log(
    `\n结果：${missed === 0 ? '✅' : '❌'} ${caught}/${RUN.length} 个变异全部被抓到，守卫有效`,
  );
  if (missed > 0) process.exit(1);
}

void main();
