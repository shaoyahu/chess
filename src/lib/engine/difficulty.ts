/**
 * 难度档定义 —— analysis.ts / uci-backend.ts 共用。
 *
 * 为什么要单独这个文件：难度常量既被「同步 builtin 引擎」用，也被
 * 「异步 Stockfish 后端」用。两边都要 import 同一个运行时常量，
 * 如果常量留在 analysis.ts，而 analysis.ts 又要 import uci-backend.ts，
 * 就会形成**运行时循环依赖**（CJS/ESM 下都可能拿到 undefined）。
 * 把常量挪到这里，两边都只依赖这个叶子模块，循环就断了。
 *
 * ## 难度是怎么做出来的（2026-12-11 实测后再次重写）
 *
 * 这套参数被推翻过两次，每次都是被**实测**推翻的，所以这里把结论写清楚：
 *
 * **第一版（UCI_Elo 限强 + 深度上限 + 时间预算）—— 做不出梯度。**
 * 实测：把 `UCI_Elo` 从 1320 提到 1900，棋力几乎没变
 * （每步相对满血引擎的平均损失 72.6cp → 65.0cp；两档几乎一样强）。
 * 原因可以推导：Stockfish 的限强机制是「在一堆好棋里挑一个较弱的」，
 * 而搜索越深、候选池里的着法越强 —— 它挑「较弱的」也照样远超人类。
 *
 * **第二版（Skill Level + 时间预算）—— 分数是抄的，弱化不可预测。**
 * 界面上写「入门 ≈1320 分」（Stockfish 公开刻度反解），但实测真实对局里
 * 入门档 AI 的每步损失只有 **48~52cp**、送子 3~5 次 —— 真实棋力约 2000 分，
 * 而不是 1320。根因：**Skill Level 的弱化幅度取决于时间预算**，
 * 满血 SF 在 150ms 内本来就有 ≈2000 分，技能档只能在上头再削一点。
 * 于是「弱档」根本没那么弱，玩家感知就是「入门也很能打」（≈ master 档）。
 *
 * **第三版（当前）：搜索深度上限 = 强度主轴。**
 * 深度 → 强度是**单调、可复现、可实测**的：想要多弱就给多浅的深度。
 * 时间预算退成「病态局面的兜底 + 玩家感知的思考时长」。
 * 界面上显示的分数改为**我们自己实测出来的值**（见 `DIFFICULTY_REF_ELO`），
 * 不再抄任何公开刻度 —— 抄来的刻度在短时限下跟真实棋力对不上。
 */

/** 难度档 */
export type Difficulty = 'newbie' | 'easy' | 'normal' | 'advanced' | 'hard';

/**
 * 档位顺序（弱 → 强）。
 *
 * 界面按这个顺序排，门禁也按这个顺序断言「严格递增」。
 */
export const DIFFICULTY_ORDER: readonly Difficulty[] = [
  'newbie',
  'easy',
  'normal',
  'advanced',
  'hard',
];

/** 一档的引擎参数 */
export interface DifficultyTuning {
  /**
   * **搜索深度上限** —— 强度的唯一主轴。
   *
   * 浅搜索看不到远期的东西，所以弱档会真的漏看战术、真的把东西送掉
   * （实测：深度每降 2~3 档，每步损失就明显上一个台阶）。
   */
  depth: number;
  /**
   * 每步时间上限（毫秒）—— **必须给足**，让深度真的能到达。
   *
   * 时间上限是**兜底**，不是强度的一部分：深度先到就停。
   * 但如果时间给太少，引擎在时限内到不了那个深度 → 实际强度比标称低 →
   * 界面上的分数又跟真实状态对不上了（这正是本轮要消灭的问题）。
   * 所以宁可给足：弱档用不满（深度浅，几毫秒就返回），强档用满也不亏。
   */
  timeMs: number;
}

/**
 * 五档的引擎参数。
 *
 * 数值由 `npm run calibrate:strength` 在**生产服务器环境**实测标定：
 * 每个候选深度跟满血参照档对打若干局，用胜率换算 Elo 差。
 * 改这里之前请先看 PLAN.md 的 AQ 段（标定方法与实测数据）。
 */
export const DIFFICULTY_TUNING: Record<Difficulty, DifficultyTuning> = {
  newbie: { depth: 3, timeMs: 400 },
  easy: { depth: 5, timeMs: 700 },
  normal: { depth: 8, timeMs: 1200 },
  advanced: { depth: 11, timeMs: 2000 },
  hard: { depth: 15, timeMs: 3000 },
};

/**
 * 各档的**实测参考分**（人类 Elo 刻度）。
 *
 * 口径（重要，别再抄公开刻度）：
 * - 这是**我们自己实测**出来的：相邻两档交替先手对打 20 局，
 *   得分率换算 Elo 差，再从最强档往回累加（方法见 `scripts/calibrate-difficulty.ts`，
 *   复算：`npm run calibrate:difficulty -- --ladder --games=20`）。
 * - **档与档之间的差值是精确实测的**（d3→d5 −215、d5→d8 −382、
 *   d8→d11 −241、d11→d15 −168 Elo）。
 * - 绝对分的锚点：最强档（单线程、16MB hash、深度 15）取 **2500（±100）** ——
 *   单线程 Stockfish 在这个深度的公开强度区间是 2400~2600，取中值。
 * - 标定条件：强度轴是**搜索深度**，所以结果**跨机器可迁移**
 *   （同一个深度在任何机器上棋力相同；CPU 快慢只影响能不能在时限内到达）。
 * - 所以界面上标「≈」。
 *
 * ⚠️ 别再抄 Stockfish 的公开刻度（skill 0 = 1320 那种）：那个刻度是
 * 60s+0.6s、默认线程下标定的，抄它必然跟真实棋力对不上 ——
 * 实测过：抄刻度时「入门」实际有 ≈2000 分，玩家反馈「入门比大师还难」。
 */
export const DIFFICULTY_REF_ELO: Record<Difficulty, number> = {
  newbie: 1500,
  easy: 1700,
  normal: 2100,
  advanced: 2350,
  hard: 2500,
};

/** 该档的引擎参数（未知档位回落到 normal） */
export function tuningOf(difficulty: Difficulty): DifficultyTuning {
  return DIFFICULTY_TUNING[difficulty] ?? DIFFICULTY_TUNING.normal;
}

/** 该档的搜索深度上限 */
export function depthOf(difficulty: Difficulty): number {
  return tuningOf(difficulty).depth;
}

/** 该档的每步时间上限（毫秒） */
export function timeMsOf(difficulty: Difficulty): number {
  return tuningOf(difficulty).timeMs;
}

/** 该档的实测参考分（人类 Elo 刻度） */
export function refEloOf(difficulty: Difficulty): number {
  return DIFFICULTY_REF_ELO[difficulty] ?? DIFFICULTY_REF_ELO.normal;
}

/** 每档难度的默认时间预算（毫秒）—— builtin 引擎用 */
export function defaultTimeMs(difficulty: Difficulty): number {
  return timeMsOf(difficulty);
}

/** 该档的最大搜索深度 —— builtin 引擎用 */
export function maxDepthOf(difficulty: Difficulty): number {
  return depthOf(difficulty);
}

/**
 * builtin 引擎（没有 Stockfish 时的兜底）各档的深度上限。
 *
 * **故意不与 Stockfish 共用一张表**：builtin 是自研引擎，同一个深度数
 * 的强度跟 Stockfish 差着一个量级（自研 depth 8 ≈ 新手水平，
 * Stockfish depth 8 已经是中上水平）。共用一张表会让兜底路径变得又慢又不对。
 *
 * 兜底引擎的强度本来就比主力引擎低 —— 它的作用是「没装 Stockfish 也能开局」，
 * 不是「跟主力引擎一样强」。
 */
export const MAX_DEPTH: Record<Difficulty, number> = {
  newbie: 1,
  easy: 2,
  normal: 3,
  advanced: 5,
  hard: 8,
};

/**
 * builtin 引擎各档的时间预算（毫秒）。
 *
 * 与 Stockfish 各档**保持同一组数字** —— 兜底引擎和主力引擎的「想多久」
 * 应该一致，否则换后端玩家会感觉 AI 性格变了。
 */
export const DEFAULT_TIME_MS: Record<Difficulty, number> = {
  newbie: 150,
  easy: 250,
  normal: 400,
  advanced: 700,
  hard: 1200,
};
