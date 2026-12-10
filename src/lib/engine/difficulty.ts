/**
 * 难度档定义 —— analysis.ts / uci-backend.ts 共用。
 *
 * 为什么要单独一个文件：难度常量既被「同步 builtin 引擎」用，也被
 * 「异步 Stockfish 后端」用。两边都要 import 同一个运行时常量，
 * 如果常量留在 analysis.ts，而 analysis.ts 又要 import uci-backend.ts，
 * 就会形成**运行时循环依赖**（CJS/ESM 下都可能拿到 undefined）。
 * 把常量挪到这里，两边都只依赖这个叶子模块，循环就断了。
 *
 * ## 难度是怎么做出来的（2026-12-10 实测后重写）
 *
 * **旧做法**：`UCI_Elo` 限强 + 深度上限 + 时间预算。
 *
 * 实测发现它**做不出梯度**：把 `UCI_Elo` 从 1320 提到 1900，棋力几乎没变
 * （每步相对满血引擎的平均损失 72.6cp → 65.0cp；两档几乎一样强）。
 * 原因可以推导：Stockfish 的限强机制是「在一堆好棋里挑一个较弱的」，
 * 而搜索深度越深，候选池里的着法越强 —— 它挑「较弱的」也照样远超人类。
 *
 * **新做法**：难度 = **Skill Level**（0~19）+ 深度上限 + 时间预算。
 *
 * Skill Level 是 Stockfish 官方的**拟人化限强**：它会主动挑一个明显较差的着法，
 * 所以下的错棋像人（实测：同一局面连跑两次着法不同），而且**不依赖深度**。
 * 深度上限退化成兜底（防止病态局面搜太久），时间预算则是玩家能直接感知到的
 * 「电脑想多久」。
 *
 * ⚠️ **一个必须知道的坑**：`UCI_LimitStrength` 会**覆盖** Skill Level
 * （Stockfish 官方文档：「This option overrides Skill Level」）。
 * 所以限强档必须把 `UCI_LimitStrength` 设成 false，只用 Skill Level；
 * 两个一起开，Skill Level 会被吃掉（限强档就退化成「按 Elo 挑」的老样子）。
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
   * Stockfish **Skill Level**（0~19）—— 唯一的限强抓手。
   *
   * 0 是 Stockfish 的官方下限（≈1320），再往下它不允许。
   */
  skill: number;
  /**
   * 每步时间预算（毫秒）—— 玩家能直接感知到的「电脑想多久」。
   *
   * **时间预算同时兜住「病态局面无限加深」** —— 所以不需要再单列一个深度上限：
   * 加了深度上限反而会两头出错 ——
   *   1. 深度先到就提前返回，时间预算形同虚设（实测 depth 4 只要几毫秒）；
   *   2. 深度上限让 AI 实际比标称分更弱，界面上的分数就跟真实状态对不上了。
   */
  timeMs: number;
}

/**
 * 五档的引擎参数。
 *
 * 数值是按**公开 Elo 刻度等距铺开**选的（1320 → 3100 五等分），
 * 再用实测对局粗验过阶梯单调（每档确实比下一档弱）。
 * 改这里之前请先看 README「AI 难度」一节里的标定方法。
 */
export const DIFFICULTY_TUNING: Record<Difficulty, DifficultyTuning> = {
  newbie: { skill: 0, timeMs: 150 },
  easy: { skill: 3, timeMs: 250 },
  normal: { skill: 5, timeMs: 400 },
  advanced: { skill: 8, timeMs: 700 },
  hard: { skill: 16, timeMs: 1200 },
};

/**
 * Stockfish 的**满血技能档**。
 *
 * **20 才是「完全不削弱」** —— 引擎选项的默认值就是 20（实测 `uci` 输出：
 * `option name Skill Level type spin default 20 min 0 max 20`）。
 * 19 其实是 3190 那一档（离满血还差一截），拿它当"满血"会让辅助下棋的推荐
 * 稍微弱于最强着法 —— 辅助下棋要的就是最强那档，所以这里必须是 20。
 */
export const FULL_POWER_SKILL = 20;

/**
 * builtin 引擎（没有 Stockfish 时的兜底）各档的深度上限。
 *
 * builtin 是自研引擎，没有 Skill Level 那套机制，
 * 所以它的难度靠「搜得浅」+「偶尔故意走次优」（见 analysis.ts）。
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

/**
 * Stockfish 的公开换算式（`src/search.h`）：参考 Elo → Skill Level。
 *
 * 上游用它把 `UCI_Elo` 映射成技能档；这里拿它的反函数，
 * 让「这一档≈多少分」能**从 skill 值算出来**，而不是另抄一张表 ——
 * 抄表就会多一个可能漂移的事实来源。
 */
function eloToSkillLevel(elo: number): number {
  const e = (elo - 1320) / (3190 - 1320);
  const level = ((37.2473 * e - 40.8525) * e + 22.2943) * e - 0.311438;
  return Math.min(19, Math.max(0, level));
}

/**
 * Skill Level → 参考 Elo（对上面那条曲线二分反解）。
 *
 * 口径说明：这是 Stockfish **公开的参考刻度**（上游在 60s+0.6s 下标定），
 * 不是我们自己的实测分。所以界面上标「≈」。
 */
export function skillLevelToRefElo(skill: number): number {
  let lo = 1320;
  let hi = 3190;
  for (let i = 0; i < 40; i += 1) {
    const mid = (lo + hi) / 2;
    if (eloToSkillLevel(mid) < skill) lo = mid;
    else hi = mid;
  }
  return Math.round(lo);
}

/** 该档的引擎参数 */
export function tuningOf(difficulty: Difficulty): DifficultyTuning {
  return DIFFICULTY_TUNING[difficulty] ?? DIFFICULTY_TUNING.normal;
}

/** 该档的 Skill Level */
export function skillLevelOf(difficulty: Difficulty): number {
  return tuningOf(difficulty).skill;
}

/** 该档在 Stockfish 上的时间预算（毫秒） */
export function stockfishTimeMsOf(difficulty: Difficulty): number {
  return tuningOf(difficulty).timeMs;
}

/** 该档的参考棋力分（人类 Elo 刻度，Stockfish 公开换算） */
export function refEloOf(difficulty: Difficulty): number {
  return skillLevelToRefElo(skillLevelOf(difficulty));
}

/** 每档难度的默认时间预算（毫秒）—— builtin 引擎用 */
export function defaultTimeMs(difficulty: Difficulty): number {
  return DEFAULT_TIME_MS[difficulty] ?? DEFAULT_TIME_MS.normal;
}

/** 该档的最大搜索深度 —— builtin 引擎用 */
export function maxDepthOf(difficulty: Difficulty): number {
  return MAX_DEPTH[difficulty] ?? MAX_DEPTH.normal;
}
