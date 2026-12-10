/**
 * 变异测试 —— 确认 Stockfish 接入门禁（scripts/verify-stockfish.ts）真能抓到回退。
 *
 * 为什么要做：
 * 守卫脚本自己也可能写错（比如阈值写太松、断言写反、只在一条路径上生效），
 * 那它就会变成一个「永远绿」的假警报。所以每个改动都要**改回 bug**，
 * 确认门禁真的会变红 —— 用进程退出码判定，不 grep 框架文本。
 *
 * 这条链路横跨 6 个文件，所以备份/还原要按文件处理。
 *
 * 用法：npm run mutate:stockfish
 *      npx tsx scripts/mutate-stockfish.ts M5    # 只跑名字里含 M5 的变异
 */

import { readFileSync, writeFileSync, copyFileSync, rmSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

/** 变异作用的文件 */
const FILES = {
  uci: 'src/lib/engine/uci.ts',
  backend: 'src/lib/engine/uci-backend.ts',
  difficulty: 'src/lib/engine/difficulty.ts',
  source: 'src/lib/engine/engine-source.ts',
  pool: 'src/server/engine-pool.ts',
  worker: 'src/server/engine-worker.ts',
} as const;

type FileKey = keyof typeof FILES;

interface Mutation {
  name: string;
  /** 变异作用的文件 */
  file: FileKey;
  /** 把文件内容改回 bug 的方式 */
  apply: (src: string) => string;
}

const MUTATIONS: Mutation[] = [
  {
    // 送给引擎的局面被写死成初始局面：所有局面都按开局搜
    name: 'M1 position 命令写死 startpos（不在真实局面上搜索）',
    file: 'uci',
    apply: (src) =>
      src.replace(
        'this.write(`position fen ${opts.fen}`);',
        "this.write('position startpos');",
      ),
  },
  {
    // bestmove 解析放宽：非法着法字符串也能通过
    name: 'M2 parseUciMove 的正则放宽（非法着法也能解析出来）',
    file: 'uci',
    apply: (src) =>
      src.replace(
        'const m = /^([a-h][1-8])([a-h][1-8])([qrbn])?$/.exec(uci.trim());',
        'const m = /^(.+)(.+)([qrbn])?$/.exec(uci.trim());',
      ),
  },
  {
    // 搜索超时后不报错，而是伪造一个着法糊弄上层
    name: 'M3 搜索超时不报错（伪造一个着法返回）',
    file: 'uci',
    apply: (src) =>
      src.replace(
        'reject(new UciError(`引擎搜索超时（${hardTimeout}ms）`));',
        "resolve({ uci: 'a1a1', from: 'a1', to: 'a1', scoreCp: 0, depth: 0, nodes: 0 });",
      ),
  },
  {
    // 着法不再用 chess.js 复核：引擎给出什么都不管
    name: 'M4 引擎着法不再复核（直接判定为无着可走）',
    file: 'backend',
    apply: (src) =>
      src.replace(
        '  const candidate: EngineMove = {\n    from: best.from,',
        '  if (best) return null;\n  const candidate: EngineMove = {\n    from: best.from,',
      ),
  },
  {
    // 限强开关写反：easy 档反而不限强，hard 档反而被限住
    name: 'M5 限强开关写反（easy 不限强、hard 被限住）',
    file: 'backend',
    apply: (src) =>
      src.replace(
        'const wantLimit = opts.limitStrength !== false;',
        'const wantLimit = opts.limitStrength === false;',
      ),
  },
  {
    // 难度档的 Skill Level 映射写错：最弱档被写成最强档，难度梯度整个倒过来
    name: 'M6 难度档的 Skill Level 映射写错（newbie 被写成最强档）',
    file: 'difficulty',
    apply: (src) =>
      src.replace(
        '  newbie: { skill: 0, timeMs: 150 },',
        '  newbie: { skill: 16, timeMs: 150 },',
      ),
  },
  {
    // 不再优先用系统引擎，一律退回 npm 包
    name: 'M7 引擎发现不再优先系统引擎',
    file: 'source',
    apply: (src) => src.replace('  if (system) {', '  if (false && system) {'),
  },
  {
    // 引擎池退化成单进程：并发请求全部串行
    name: 'M8 引擎池退化成单进程（并发能力消失）',
    file: 'pool',
    apply: (src) =>
      src.replace(
        'this.maxWorkers = Math.max(1, opts.maxWorkers ?? defaultMaxWorkers());',
        'this.maxWorkers = 1;',
      ),
  },
  {
    // 子进程忽略 backend 字段：一律走自研引擎，Stockfish 形同虚设
    name: 'M9 子进程忽略 backend 字段（一律走自研引擎）',
    file: 'worker',
    apply: (src) => src.replace("const backend = req.backend ?? 'auto';", "const backend = 'builtin';"),
  },
  {
    // 难度档不下发时间预算：引擎会用默认的 1 秒，弱档也要想一秒
    name: 'M10 难度档不下发时间预算（弱档也在满血思考）',
    file: 'backend',
    apply: (src) =>
      src.replace(
        'const timeMs = opts.timeMs ?? (wantLimit ? stockfishTimeMsOf(difficulty) : 2000);',
        'const timeMs = opts.timeMs ?? 2000;',
      ),
  },
  {
    // 找到杀棋后不再 stop：引擎会一路虚搜到时间耗尽，玩家白等
    // （实测 npm 那个 JS 构建在找到杀棋后会一路冲到 depth 245）
    name: 'M12 找到杀棋后不再 stop（白等满时间预算）',
    file: 'uci',
    apply: (src) =>
      src.replace(
        "return /\\bscore mate\\b/.test(line);",
        'return false;',
      ),
  },
  {
    // 不再跳过 npm 包的软链：npm 环境下会把慢一档的 JS 构建当成系统引擎
    name: 'M13 不再跳过 npm 包软链（慢一档的 JS 构建被当成系统引擎）',
    file: 'uci',
    apply: (src) => src.replace('if (isNpmShim(full)) continue;', 'if (false && isNpmShim(full)) continue;'),
  },
  {
    // 难度档又加回深度上限：时间预算形同虚设（深度先到就返回），
    // 而且 AI 实际比标称分更弱 → 界面上的分数跟真实状态对不上
    name: 'M11 难度档又加回深度上限（时间预算形同虚设）',
    file: 'backend',
    apply: (src) =>
      src.replace(
        'const depth = opts.depth;',
        'const depth = opts.depth ?? 6;',
      ),
  },
  {
    // Skill Level 没下发：所有档位都是满血引擎，难度完全消失
    name: 'M14 Skill Level 没下发（所有档位都是满血）',
    file: 'backend',
    apply: (src) =>
      src.replace(
        "engine.setOption('Skill Level', wantSkill);",
        "engine.setOption('Skill Level', 20);",
      ),
  },
  {
    // 打开 UCI_LimitStrength：官方文档说它会**覆盖** Skill Level，
    // 于是限强档又退回「按 UCI_Elo 在候选池里挑」的老机制（做不出梯度）
    name: 'M15 打开 UCI_LimitStrength（覆盖掉 Skill Level）',
    file: 'backend',
    apply: (src) =>
      src.replace(
        "engine.setOption('UCI_LimitStrength', 'false');",
        "engine.setOption('UCI_LimitStrength', 'true');",
      ),
  },
  {
    // 参考分的反解公式被改坏：界面上显示的分数不再是 Stockfish 公开刻度
    name: 'M16 参考分的反解公式被改坏（skill 0 不再对应 1320）',
    file: 'difficulty',
    apply: (src) =>
      src.replace(
        'const e = (elo - 1320) / (3190 - 1320);',
        'const e = (elo - 1500) / (3190 - 1320);',
      ),
  },
  {
    // 满血技能档写成 19：辅助下棋的推荐会弱于最强着法（19 其实是 3190 那一档）
    name: 'M17 满血技能档写成 19（辅助下棋不是最强那档）',
    file: 'difficulty',
    apply: (src) =>
      src.replace(
        'export const FULL_POWER_SKILL = 20;',
        'export const FULL_POWER_SKILL = 19;',
      ),
  },
  {
    // MultiPV 之前不再把引擎拉回满血：解说用的分值被限强污染，
    // 「这手好在哪」的比较就是拿弱档分值在比
    name: 'M18 MultiPV 前不再拉回满血档（分值被限强污染）',
    file: 'backend',
    apply: (src) =>
      src.replace(
        'if (this.currentSkill !== FULL_POWER_SKILL) {',
        'if (false) {',
      ),
  },
  {
    // 启动时把记录里的档位写死成 19：引擎实际在 20，但记录说 19 —— 漂移
    name: 'M19 启动时记录的档位写死 19（记录与真实档位漂移）',
    file: 'backend',
    apply: (src) =>
      src.replace(
        'engine.setOption(\'Skill Level\', FULL_POWER_SKILL);\n      this.currentSkill = FULL_POWER_SKILL;\n      this.engine = engine;',
        'engine.setOption(\'Skill Level\', FULL_POWER_SKILL);\n      this.currentSkill = 19;\n      this.engine = engine;',
      ),
  },
];

function runGuard(): { code: number; out: string } {
  const r = spawnSync('npx', ['tsx', 'scripts/verify-stockfish.ts'], {
    cwd: process.cwd(),
    encoding: 'utf-8',
  });
  return { code: r.status ?? -1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

function main(): void {
  const root = process.cwd();
  const paths: Record<FileKey, string> = {
    uci: resolve(root, FILES.uci),
    backend: resolve(root, FILES.backend),
    difficulty: resolve(root, FILES.difficulty),
    source: resolve(root, FILES.source),
    pool: resolve(root, FILES.pool),
    worker: resolve(root, FILES.worker),
  };
  const backupDir = resolve(root, '.stockfish-mutation-backup');
  const originals = new Map<FileKey, string>();

  for (const key of Object.keys(paths) as FileKey[]) {
    if (!existsSync(paths[key])) {
      console.error(`❌ 源文件不存在: ${paths[key]}`);
      process.exit(1);
    }
    originals.set(key, readFileSync(paths[key], 'utf-8'));
  }

  console.log('变异测试：Stockfish 链路 6 个源文件 × scripts/verify-stockfish.ts\n');
  console.log('基线：未变异 → 门禁通过');

  let caught = 0;
  let missed = 0;

  const filter = process.argv[2];
  const targets = filter ? MUTATIONS.filter((m) => m.name.includes(filter)) : MUTATIONS;
  if (targets.length === 0) {
    console.log(`❌ 没有名字包含「${filter}」的变异`);
    process.exit(1);
  }

  try {
    // 基线：未变异必须全绿，否则谈不上「变异能被抓到」
    const base = runGuard();
    if (base.code !== 0) {
      console.log('\n❌ 基线门禁就是红的 —— 先修好门禁再做变异测试');
      console.log(base.out);
      process.exit(1);
    }
    console.log('基线通过 ✅\n');

    for (const m of targets) {
      const original = originals.get(m.file)!;
      const mutated = m.apply(original);
      if (original === mutated) {
        console.log(`\n❌ ${m.name}\n   ⚠️  变异没有生效（没匹配到目标字符串）—— 守卫可能是假绿`);
        missed += 1;
        continue;
      }
      // 只改这一个文件，其它文件保持原样
      writeFileSync(paths[m.file], mutated, 'utf-8');
      const { code, out } = runGuard();
      if (code !== 0) {
        caught += 1;
        const line = out
          .split('\n')
          .filter((l) => l.includes('❌'))
          .slice(0, 3)
          .join('\n');
        console.log(`✅ ${m.name}\n   门禁变红 ✅\n${line}\n`);
      } else {
        missed += 1;
        console.log(`\n❌ ${m.name}\n   ⚠️  门禁仍然全绿 —— 这条守卫抓不到这个回退（假绿）\n`);
      }
      // 每条之后立刻还原，避免下一条在污染态上叠加
      writeFileSync(paths[m.file], original, 'utf-8');
    }
  } finally {
    // 无论如何都要还原源码（跑一半被打断也会走到这里）
    for (const [key, content] of originals) {
      writeFileSync(paths[key], content, 'utf-8');
    }
    rmSync(backupDir, { recursive: true, force: true });
    let allRestored = true;
    for (const [key, content] of originals) {
      if (readFileSync(paths[key], 'utf-8') !== content) allRestored = false;
    }
    console.log(`\n源码已还原：${allRestored ? '✅' : '❌ 与原始内容不一致'}`);
    if (!allRestored) process.exitCode = 1;
  }

  console.log(`\n结果：抓到 ${caught} / ${targets.length}，漏掉 ${missed}`);
  if (missed > 0) {
    console.log('❌ 有变异没被门禁抓到');
    process.exit(1);
  }
  console.log('✅ 全部变异都被门禁抓到');
}

main();
