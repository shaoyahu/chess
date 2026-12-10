/**
 * **「棋谱导入」门禁（`scripts/verify-pgn-import.ts`）的变异测试** ——
 * 把实现改回 bug，确认门禁真的会红。
 *
 * 为什么必须做：
 *   门禁自己出 bug（恒真、判据写错、匹配到别的元素）时，「全绿」是假的 ——
 *   假绿比没有门禁更危险，人会开始忽略它。
 *   所以每条门禁都要被**故意打坏一次**，确认它真的会红。
 *
 * 判定方式（按项目规矩）：
 *   看**进程退出码** + 门禁自己打印的 ❌ 行 —— 两者都对才算抓到。
 *   ❌ 行里必须带**门禁编号**（P1~P10）。
 *
 * 与其它变异脚本的一处不同：
 *   别的脚本是「改源码 → build → 重启那个共享服务 → 跑门禁」；
 *   这一套的门禁**自己起一个隔离的 dev 服务**（见 `scripts/lib/test-server.ts`），
 *   所以这里**不用 build、也不用重启** —— dev 模式按需编译，源码一改，下次请求就是新代码。
 *
 * 用法：
 *   npx tsx scripts/mutate-pgn-import.ts [--filter=片段] [--dry]
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { allGateIds, checkGroupCoverage, groupsOfGate } from './lib/gate-groups';
import { IMPORT_GROUPS } from './lib/import-groups';

const ROOT = process.cwd();

interface Mutation {
  /** 变异名 */
  name: string;
  /** 要改的文件（相对项目根） */
  file: string | string[];
  /**
   * 原文（必须**整行精确匹配**、且唯一命中）。
   * 给**数组**时表示「一次改多处」。
   */
  from: string | string[];
  /** 改成的文字；数组时与 from 一一对应 */
  to: string | string[];
  /** 预期变红的门禁编号 */
  expect: string;
}

/** 把 from/to 统一成等长数组 */
function pairs(m: Mutation): { from: string; to: string }[] {
  const froms = Array.isArray(m.from) ? m.from : [m.from];
  const tos = Array.isArray(m.to) ? m.to : [m.to];
  if (froms.length !== tos.length) {
    throw new Error(`变异「${m.name}」的 from/to 数量对不上（${froms.length} vs ${tos.length}）`);
  }
  return froms.map((f, i) => ({ from: f, to: tos[i] }));
}

/** 这条变异涉及哪些文件 */
function filesOf(m: Mutation): string[] {
  return Array.isArray(m.file) ? m.file : [m.file];
}

const MUTATIONS: Mutation[] = [
  {
    /*
     * 【一】**变着里的着法也走进去**（不再丢弃 `( … )`）。
     *
     * 变着是「对手如果那么走」的假设 —— 把它当主线走，
     * 导入出来的棋谱就多出好几手，棋谱与局面全错。
     */
    name: '【一】变着里的着法也走进去（主线不再是主线）',
    file: 'src/lib/pgn-import.ts',
    from: `      if (depth === 0) tokens.push(buf);`,
    to: `      tokens.push(buf); // 变异：变着里的着法也走进去`,
    expect: 'P11',
  },
  {
    /*
     * 【二】**非法着法不报错**（静默截断）。
     *
     * 用户粘了一份残谱，页面显示「导入成功」，少了一半棋他自己不知道 ——
     * 这比报错糟得多。
     */
    name: '【二】非法着法不报错（静默截断，导入半盘也算成功）',
    file: 'src/lib/pgn-import.ts',
    from: `    if (!move) {
      throw new PgnParseError(\`第 \${moveNumber} 手「\${token}」不是合法着法\`, token, moveNumber);
    }`,
    to: `    if (!move) {
      // 变异：非法着法不报错，直接截断
      break;
    }`,
    expect: 'P8',
  },
  {
    /*
     * 【三】**不读 [FEN]**（起始局面永远是标准开局）。
     *
     * 残局棋谱（从某个局面开始下的）导入后局面就全错了 ——
     * 棋谱的第一手是照着那个残局局面走的。
     */
    name: '【三】不读 [FEN]（起始局面永远是标准开局）',
    file: 'src/lib/pgn-import.ts',
    from: `  const fen = headers.FEN?.trim();`,
    to: `  const fen = undefined; // 变异：不读 [FEN]`,
    expect: 'P9',
  },
  {
    /*
     * 【四】导入后**停在终局**（而不是开局）。
     *
     * 导入棋谱的自然起点是**开局** —— 一步步往下走。
     * 一上来就跳到最后一步，等于把棋谱倒着看。
     *
     * 注意改的是**页面里那句 `replay.start(0)`**，不是 `startAt` ——
     * `startAt` 只决定 `start()` 不带参数时的落点；
     * 页面显式传了 `0`，改 `startAt` 是**空变异**（门禁当然抓不到）。
     */
    name: '【四】导入后停在终局（不是开局）',
    file: 'src/app/import/page.tsx',
    from: `    if (game) replay.start(0);`,
    to: `    if (game) replay.start(replay.total); // 变异：导入后停在终局`,
    expect: 'P2',
  },
  {
    /*
     * 【五】「下一步」**不往前走**。
     *
     * 只做上一步不做下一步，也是坏的。
     */
    name: '【五】「下一步」不往前走（只能往回走）',
    file: 'src/hooks/useReplay.ts',
    from: `    setCursor((c) => Math.min(stepsRef.current.length, c + 1));`,
    to: `    setCursor((c) => c); // 变异：下一步不往前走`,
    expect: 'P3',
  },
  {
    /*
     * 【六】「上一步」**不往回走**。
     */
    name: '【六】「上一步」不往回走（只能往前走）',
    file: 'src/hooks/useReplay.ts',
    from: `    setCursor((c) => Math.max(0, c - 1));`,
    to: `    setCursor((c) => c); // 变异：上一步不往回走`,
    expect: 'P3',
  },
  {
    /*
     * 【七】「还原」**不回到起始局面**。
     */
    name: '【七】「还原」不回到起始局面（点了没反应）',
    file: 'src/hooks/useReplay.ts',
    from: `    setCursor(0);
  }, [freeFen]);`,
    to: `    setCursor((c) => c); // 变异：还原不回到起始局面
  }, [freeFen]);`,
    expect: 'P5',
  },
  {
    /*
     * 【八】自由走棋**只允许走当前走子方**（另一方的子点不动）。
     *
     * 需求原话：「也可以自己下」—— 自己下的意思是可以操控**任意一方**。
     * 少了「翻走子方」这一步，自由走棋就退化成只能走一方，等于半条需求没实现。
     */
    name: '【八】自由走棋只允许走当前走子方（另一方的子点不动）',
    file: 'src/lib/replay.ts',
    from: `  const base = piece.color === fenTurn(fen) ? fen : flipSideToMove(fen);

  const game = new Chess(base);`,
    to: `  const base = fen; // 变异：不翻走子方 → 另一方的子走不了

  const game = new Chess(base);`,
    expect: 'P6',
  },
  {
    /*
     * 【九】自由走棋之后**不藏**步进键（三个键一直都在）。
     *
     * 沙盒里的局面不在棋谱上 —— 让「下一步」在沙盒里接着走棋谱，
     * 棋盘会从「我随手走的一步」硬跳到「棋谱里的下一手」，两边根本不是相邻两步。
     */
    name: '【九】自由走棋后不藏步进键（上一步/下一步一直在）',
    file: 'src/app/import/page.tsx',
    from: `            {!replay.free && (`,
    to: `            {true && ( // 变异：自由走棋后不藏步进键`,
    expect: 'P7',
  },
  {
    /*
     * 【十】点棋谱里的某一手**不跳转**。
     *
     * 棋谱是「边看边参照」的东西 —— 点某一手就该跳到那一手。
     */
    name: '【十】点棋谱里的某一手不跳转',
    file: 'src/hooks/useReplay.ts',
    from: `    setCursor(() => Math.max(0, Math.min(stepsRef.current.length, Math.round(n))));`,
    to: `    setCursor(() => 0); // 变异：点棋谱不跳转`,
    expect: 'P4',
  },
  {
    /*
     * 【十一】换棋谱**不换局面**（签名里少了棋谱身份）。
     *
     * 复盘靠「手数 + 末手时间戳」判断「棋谱换了没有」。
     * 导入的棋谱没有时间戳 —— 两份**手数相同**的棋谱签名会撞，
     * 于是第二份沿用第一份的局面：棋盘上还是上一盘，棋谱却是新的。
     */
    name: '【十一】换棋谱不换局面（两份手数相同的棋谱被当成同一份）',
    file: 'src/hooks/useReplay.ts',
    from: `  const signature = \`\${gameId}:\${moves.length}:\${moves[moves.length - 1]?.ts ?? 0}\`;`,
    to: `  const signature = \`\${moves.length}:\${moves[moves.length - 1]?.ts ?? 0}\`; // 变异：签名里没有棋谱身份`,
    expect: 'P10',
  },
  {
    /*
     * 【十二】**没有「导入」按钮**（整个功能入口被去掉）。
     *
     * P1 是「页面开着」的冒烟门禁 —— 它也得有变异守着，
     * 否则它就是一条「恒真」的摆设（变异脚本的覆盖报告会点名）。
     */
    name: '【十二】没有「导入」按钮（入口被去掉）',
    file: 'src/app/import/page.tsx',
    from: `            <button className="btn primary" onClick={doImport}>
              <FileDown size={15} aria-hidden="true" />
              导入
            </button>`,
    to: `            {/* 变异：没有「导入」按钮 */}`,
    expect: 'P1',
  },
];

/* ------------------------------------------------------------------ */
/* 互斥锁：同一工作区只允许一份变异脚本在跑                            */
/* ------------------------------------------------------------------ */
const LOCK_FILE = join(ROOT, 'node_modules/.cache/chess-mutate-import.lock');

function lockHeld(): boolean {
  try {
    const pid = Number(readFileSync(LOCK_FILE, 'utf8').trim());
    if (!Number.isFinite(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireLock(): void {
  if (lockHeld()) {
    console.error(
      '❌ 同一工作区已经有一份变异脚本在跑（锁文件：' +
        LOCK_FILE +
        '）。并发会互相改写源码 —— 先确认那个进程真的停了再跑。',
    );
    process.exit(1);
  }
  mkdirSync(dirname(LOCK_FILE), { recursive: true });
  writeFileSync(LOCK_FILE, String(process.pid));
}

function releaseLock(): void {
  try {
    rmSync(LOCK_FILE, { force: true });
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ */
/* 工作区指纹守卫                                                       */
/* ------------------------------------------------------------------ */
const WORKSPACE_FINGERPRINT = new Map<string, string>();

function fileFingerprint(path: string): string {
  try {
    return createHash('sha1').update(readFileSync(path)).digest('hex');
  } catch {
    return 'missing';
  }
}

function expectFileAsIs(path: string): void {
  WORKSPACE_FINGERPRINT.set(path, fileFingerprint(path));
}

function snapshotWorkspace(): void {
  WORKSPACE_FINGERPRINT.clear();
  for (const m of MUTATIONS) {
    for (const f of filesOf(m)) {
      const p = join(ROOT, f);
      WORKSPACE_FINGERPRINT.set(p, fileFingerprint(p));
    }
  }
}

function assertWorkspaceUnchanged(): void {
  const changed: string[] = [];
  for (const [p, fp] of WORKSPACE_FINGERPRINT) {
    if (fileFingerprint(p) !== fp) changed.push(p.replace(`${ROOT}/`, ''));
  }
  if (changed.length > 0) {
    throw new Error(
      '工作区在变异期间被别人改过：' +
        changed.join('、') +
        '（本轮结论不可信，且继续跑会把人家的改动还原掉）—— 先停手，确认改动归属后再跑。',
    );
  }
}

/* --dry：只检查目标串命中次数，不真的改文件 */
const DRY = process.argv.includes('--dry');
const FILTER = process.argv.find((a) => a.startsWith('--filter='))?.slice('--filter='.length) ?? '';
const RUN = FILTER ? MUTATIONS.filter((m) => m.name.includes(FILTER)) : MUTATIONS;
if (RUN.length === 0) {
  console.error(`❌ 没有名字里含「${FILTER}」的变异`);
  process.exit(1);
}

/** 这条变异要跑哪几组门禁 */
function groupsFor(m: Mutation): string[] {
  const gs = groupsOfGate(IMPORT_GROUPS, m.expect);
  if (gs.length === 0) {
    throw new Error(
      `变异「${m.name}」期望的「${m.expect}」不属于任何门禁组 —— ` +
        `它没法被分组跑，也就没法保证这条变异一定抓得到。`,
    );
  }
  return gs;
}

/** 从门禁输出里抽出「实际变红了哪些门禁」（❌ 行开头就是门禁编号）。 */
function extractRedGateIds(out: string): string[] {
  const ids = new Set<string>();
  for (const line of out.split('\n')) {
    if (!line.includes('❌')) continue;
    const m = line.match(/❌\s*([A-Z]{1,2}\d+[a-z]?)\b/);
    if (m) ids.add(m[1]);
  }
  return [...ids];
}

/** 门禁编号 → 哪条变异把它打红了（跑完出覆盖报告） */
const redByGate = new Map<string, string[]>();

if (DRY) {
  let bad = 0;
  for (const m of RUN) {
    const files = filesOf(m);
    const edits = pairs(m);
    files.forEach((f, i) => {
      const src = readFileSync(join(ROOT, f), 'utf8');
      const hits = src.split(edits[i].from).length - 1;
      if (hits !== 1) {
        bad += 1;
        console.error(`❌ 变异「${m.name}」的目标串在 ${f} 里命中 ${hits} 次（必须恰好 1 次）`);
      }
    });
  }
  console.log(`\n${DRY ? '（dry-run，未改任何文件）' : ''} 共 ${RUN.length} 条变异，${bad} 条目标串不对`);
  process.exit(bad === 0 ? 0 : 1);
}

/* 组覆盖硬自检：「按组强制」这条规矩的执行点 —— 每个组至少一条变异守着 */
const coverageProblems = checkGroupCoverage(
  IMPORT_GROUPS,
  MUTATIONS.map((m) => ({ id: m.name, expect: m.expect })),
  new Map(MUTATIONS.map((m) => [m.name, groupsFor(m)] as [string, string[]])),
);
if (coverageProblems.length > 0) {
  console.error('\n❌ 组覆盖自检不通过：');
  for (const p of coverageProblems) console.error(`   · ${p}`);
  process.exit(1);
}

acquireLock();
process.on('exit', releaseLock);
snapshotWorkspace();

let caught = 0;
for (const m of RUN) {
  const files = filesOf(m);
  const edits = pairs(m);
  if (files.length !== edits.length) {
    console.error(`❌ 变异「${m.name}」的文件数与编辑数对不上（${files.length} vs ${edits.length}）`);
    process.exit(1);
  }
  const originals = files.map((f) => readFileSync(join(ROOT, f), 'utf8'));
  files.forEach((f, i) => {
    const hits = originals[i].split(edits[i].from).length - 1;
    if (hits !== 1) {
      console.error(`❌ 变异「${m.name}」的目标串在 ${f} 里命中 ${hits} 次（必须恰好 1 次）`);
      process.exit(1);
    }
  });
  const groups = groupsFor(m);
  console.log(`\n▶ 变异：${m.name}（期望 ${m.expect} 变红，跑 ${groups.join('、')} 组）`);
  assertWorkspaceUnchanged();
  try {
    files.forEach((f, i) => {
      const mutated = originals[i].replace(edits[i].from, edits[i].to);
      if (mutated === originals[i]) {
        console.error(`❌ 变异「${m.name}」改完之后 ${f} 没变（空变异）`);
        process.exit(1);
      }
      writeFileSync(join(ROOT, f), mutated);
      expectFileAsIs(join(ROOT, f));
    });

    const r = spawnSync('npx', ['tsx', 'scripts/verify-pgn-import.ts'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 600000,
    });
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    const redGates = extractRedGateIds(out);
    for (const g of redGates) {
      if (!redByGate.has(g)) redByGate.set(g, []);
      redByGate.get(g)!.push(m.name);
    }
    const gateRed = redGates.includes(m.expect);
    const nonzero = r.status !== 0;
    if (gateRed && nonzero) {
      caught += 1;
      console.log(`   ✅ 抓到了：${m.expect} 变红，且进程退出码 ${r.status}`);
    } else {
      console.error(`   ❌ 没抓到！gateRed=${gateRed} exitCode=${r.status} redGates=${redGates.join(',')}`);
      console.error(out.slice(-3000));
    }
  } finally {
    files.forEach((f, i) => {
      writeFileSync(join(ROOT, f), originals[i]);
      expectFileAsIs(join(ROOT, f));
    });
  }
}

/* ------------------------------------------------------------------ */
/* 覆盖报告                                                            */
/* ------------------------------------------------------------------ */
console.log(`\n📋 门禁覆盖报告`);
for (const group of Object.keys(IMPORT_GROUPS)) {
  console.log(`\n组「${group}」：`);
  const guards = MUTATIONS.filter((m) => groupsFor(m).includes(group)).map((m) => m.name);
  for (const g of IMPORT_GROUPS[group]) {
    const hits = redByGate.get(g) ?? [];
    console.log(`  ${g}：${hits.length ? `被 ${hits.join('、')} 打红` : '本轮没被打红'}`);
  }
  if (guards.length === 0) console.log(`  ⚠️ 这一组没有任何变异守着`);
}

const neverRed = allGateIds(IMPORT_GROUPS).filter((id) => !redByGate.has(id));
if (neverRed.length > 0) {
  console.log(`\n⚠️ 这些门禁本轮一次都没被打红：${neverRed.join('、')}`);
  console.log('   （可能是判据恒真 —— 那条门禁抓不到任何东西，等于摆设）');
}

console.log(`\n合计 ${RUN.length} 条变异，抓到 ${caught} 条。`);
process.exit(caught === RUN.length ? 0 : 1);
