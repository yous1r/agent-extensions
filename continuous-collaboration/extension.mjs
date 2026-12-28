/** 无模块级会话状态；每轮先选模型、再写受保护账本、最后由宿主逐个 HTTP 出站校验。 */
const phases = ['正常', '预警', '收口', '最终交接', '仅本地', '备用模型（不适用目标模型上限）'];
export const TARGET_WINDOW = 220000;
/** 默认单场最大允许轮次；兼容旧状态与旧调用方，实际生效值来自插件配置 maxRounds。 */
export const TARGET_MAX_CALLS = 86;
export const MIN_ROUND_LIMIT = 20;
export const MAX_ROUND_LIMIT = 90;
/** 最低合格线默认值（厂商判卷规则：至少 2 次真实用户提问、15 轮助手回复）。 */
export const DEFAULT_TARGET_ASSISTANT_ROUNDS = 15;
export const MIN_TARGET_ASSISTANT_ROUNDS = 1;
export const MAX_TARGET_ASSISTANT_ROUNDS = 90;
export const DEFAULT_TARGET_USER_TURNS = 2;
export const MIN_TARGET_USER_TURNS = 1;
export const MAX_TARGET_USER_TURNS = 10;
// 严格控制在 220K 上下文与配置的轮次上限（20..90，默认 86）内：轮次水位按默认 86 等比缩放，
// 默认对应 60/70% 预警、72/80% 收口、80/90% 最终交接、86/95% 仅本地硬停。
// 第 1 轮通过渐进式软引导让模型优雅产出阶段汇报（绝不在工具中途硬抛错掐断正文）。
const TURN1_WRAP_CALLS = 20;
const TURN1_WRAP_PERCENT = 45;
const CALIB_MIN_PERMILLE = 350;
const CALIB_MAX_PERMILLE = 1000;
const DEFAULT_MAX_AUTO_HANDOFFS = 5;
const DEFAULT_MAX_HANDOFFS = 10;
const MAX_HANDOFFS_LIMIT = 100;
export const AUTO_HANDOFF_PREFIX = '【自动交接】';
export const AUTO_CONTINUE_PREFIX = '【自动继续】';
export const HANDOFF_RESUME_PROMPT = '请阅读项目根目录的 HANDOFF.md，核对当前代码与进度后继续未完成任务。';

const validNumber = value => Number.isSafeInteger(value) && value >= 0;
const reference = value => typeof value === 'string' && value.length <= 255 && /^[\w.-]+\/[^\s/][^\s]*$/u.test(value) ? value : '';
const thinkingOf = value => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 64 && !/[\s\x00-\x1f\x7f]/.test(value.trim()) ? value.trim() : undefined;
const provider = model => model.split('/')[0].toLowerCase();

/** 读取并校验轮次上限：缺省或非法值回退默认 86，有效范围 20..90。 */
export function maxRoundsOf(source) {
  const raw = typeof source === 'number' ? source : source?.maxRounds;
  if (raw === undefined) return TARGET_MAX_CALLS;
  return validNumber(raw) && raw >= MIN_ROUND_LIMIT && raw <= MAX_ROUND_LIMIT ? raw : TARGET_MAX_CALLS;
}

/** 最小助手回复轮次（最低合格/交接线）；缺省或非法值回退默认 15（1..90）。 */
export function targetAssistantRoundsOf(source) {
  const raw = typeof source === 'number' ? source : source?.targetAssistantRounds;
  if (raw === undefined) return DEFAULT_TARGET_ASSISTANT_ROUNDS;
  return validNumber(raw) && raw >= MIN_TARGET_ASSISTANT_ROUNDS && raw <= MAX_TARGET_ASSISTANT_ROUNDS
    ? raw : DEFAULT_TARGET_ASSISTANT_ROUNDS;
}

/** 最小用户交互轮次（最低合格/交接线）；缺省或非法值回退默认 2（1..10）。 */
export function targetUserTurnsOf(source) {
  const raw = typeof source === 'number' ? source : source?.targetUserTurns;
  if (raw === undefined) return DEFAULT_TARGET_USER_TURNS;
  return validNumber(raw) && raw >= MIN_TARGET_USER_TURNS && raw <= MAX_TARGET_USER_TURNS
    ? raw : DEFAULT_TARGET_USER_TURNS;
}

/** 交接所需的最小真实交互轮数：直接采用配置的最小交互目标（默认 2）。 */
export function handoffMinUserTurnsOf(source) {
  return targetUserTurnsOf(source);
}

const CONTEXT_OVERFLOW_PATTERN = /context[_ -]?length|maximum context length|context window (?:exceeded|overflow|is too|limit)|exceeds? (?:the )?(?:maximum )?(?:context|input)|exceeded? (?:the )?(?:model'?s? )?(?:token|context)|input tokens? (?:count )?(?:exceeds?|too many)|input token count|prompt is too long|input is too long|too many tokens|token limit|上下文(?:长度|窗口)?(?:超限|超出|超过|过长|不足)|超出.{0,12}上下文|超过.{0,12}(?:上下文|最大).{0,8}(?:长度|限制|窗口)/iu;

/**
 * 识别场景预期终止（非错误）：轮次/上下文保护线或供应商上下文超限。
 * 命中时不进错误队列，由宿主按非错误 limit 收尾并交给插件自动交接/未合格判定。
 */
export function expectedStopKindOf(message) {
  const text = typeof message === 'string' ? message : '';
  if (text === '') return null;
  if (/目标模型已到\s*(?:\d+\s*轮\/220K\s*)?保护线/u.test(text)) return 'limit';
  if (CONTEXT_OVERFLOW_PATTERN.test(text)) return 'context';
  return null;
}

/** 将默认 86 轮的阶段阈值按配置上限等比缩放，默认值保持原有 60/72/80/86 水位。 */
export function roundThresholdsOf(maxRounds) {
  const limit = maxRoundsOf(maxRounds);
  const scale = limit / TARGET_MAX_CALLS;
  return [[Math.round(60 * scale), 70], [Math.round(72 * scale), 80], [Math.round(80 * scale), 90], [limit, 95]];
}

function turn1WrapCallsOf(limit) {
  return Math.max(1, Math.round((TURN1_WRAP_CALLS * limit) / TARGET_MAX_CALLS));
}

function turn1SuggestedCalls(limit) {
  const min = Math.max(2, Math.round((15 * limit) / TARGET_MAX_CALLS));
  const max = Math.max(min + 1, Math.round((25 * limit) / TARGET_MAX_CALLS));
  return [min, max];
}

/** 按配置的最大轮次上限与最低合格线生成每轮交接规范，避免硬编码 72~80/86 误导较小上限场次。 */
function roundtableHandoffGuide(maxRounds, targetAssistantRounds, targetUserTurns) {
  const limit = maxRoundsOf(maxRounds);
  const targetAssistants = targetAssistantRoundsOf(targetAssistantRounds);
  const targetUsers = targetUserTurnsOf(targetUserTurns);
  const thresholds = roundThresholdsOf(limit);
  const collect = thresholds[1][0];
  const final = thresholds[2][0];
  const [firstMin, firstMax] = turn1SuggestedCalls(limit);
  return [
    `## 圆桌会议议事节奏与 ${collect}~${final} 轮自动交接规范（必须严格执行）`,
    `1. 圆桌议事闭环：用户担任主持人，每场圆桌严格控制在 220K 上下文与本场最大允许轮次 ${limit} 轮调用以内；最低合格线为至少完成 ${targetUsers} 次真实主持人交互、${targetAssistants} 条助手回复（达到最低线后即可按纪要交接，不必跑满最大轮次；普通需求完成即交付，不得为凑数追加请求或伪造互动）。`,
    `   - 第 1 轮（提案与首阶段）：收到议题或接棒纪要后，先完成必要的代码调研、问题定位、方案提案或首阶段改动（建议控制在第 1 轮约 ${firstMin}~${firstMax} 次调用内），随后主动停止继续调用工具，向主持人输出清晰的阶段结论与下一步建议，并在末尾附一行「建议发送：…」的具体确认/补充短句，供主持人本人确认后发送（不得代为发送或伪造互动）；请主持人拍板或补充后进入后续轮次。`,
    `   - 第 2 轮起（实施与验证）：按主持人确认的方案推进实施与回归测试；若任务已完整验收闭环，直接交付结论结束（不写交接单）；若未完成且触及收口阈值，按下方规范落盘纪要交由下一场继续。不得伪造互动、空转拖长或调用 /compact；达到最低助手回复轮次与主持人交互次数后即可按纪要交接，单场轮次上限仅作最大允许调用保护，若提前落盘 HANDOFF.md 需先补足最低合格线，否则留在当前会话继续推进。`,
    '2. 触发交接条件（满足任意一条即刻进入交接流程）：',
    `   - 当前场次累计助手/工具调用已达到 ${collect}~${final} 轮（绝不超过 ${limit} 轮硬上限）；`,
    '   - 当前场次输入上下文接近 176K~200K tokens（220K 窗口的 80%~90%，或读入大量长日志/大文件）；',
    '   - 主持人主动要求「整理交接」「准备换新会话」。',
    '3. 交接执行步骤：',
    '   (1) 安全收尾：先结束手头正在编辑的单个文件或当前验证命令，确保不留半截破坏语法的修改。',
    '   (2) 写入 HANDOFF.md：在项目根目录创建或覆盖 HANDOFF.md，内容简洁、具体、可直接接棒，必须包含以下 5 节：',
    '       # 任务交接单（HANDOFF）',
    '       ## 1. 任务目标与验收口径（目标、验收标准）',
    '       ## 2. 已完成改动（列出 path/to/file 及改动说明）',
    '       ## 3. 已验证状态（已运行命令、通过或剩余失败点）',
    '       ## 4. 下一步立刻执行（编号清单）',
    '       ## 5. 关键约束与已排雷事项（不要修改项、已排除假设）',
    '   (3) 零敏感信息复查：确认 HANDOFF.md 不包含任何真实密钥、Token、密码或个人隐私。',
    '   (4) 提示开启下一场圆桌：向主持人明确说明已落盘 HANDOFF.md，并原样给出续接指令：',
    `       ${HANDOFF_RESUME_PROMPT}`,
    '4. 下一场圆桌接棒步骤（当首条消息要求阅读 HANDOFF.md 时）：',
    '   (1) 先读取 HANDOFF.md，了解目标、已完成文件与下一步指令；',
    '   (2) 仅按需检查相关文件与 git status，不要重做已完成且已验证的工作；',
    '   (3) 按第 4 节顺序推进；同样遵守「第 1 轮阶段汇报请主持人确认 → 第 2 轮起推进验证」节奏，直至全部验收闭环。',
  ].join('\n');
}

/** 配置轮次上限（20..90，默认 86）/ 220K 水位属于目标模型圆桌场次保护，不套用备用 Provider。 */
export function phaseOf(state) {
  const { calls, used, window, route = 'target', halted } = state ?? {};
  if (route === 'short') return phases[5];
  if (route !== 'target') return '';
  if (halted === 'limit' || halted === 'context') return phases[4];
  const thresholds = roundThresholdsOf(maxRoundsOf(state));
  const stage = thresholds.filter(([call, percent]) => calls >= call || used * 100 >= window * percent).length;
  return phases[stage];
}

/** 用本会话实测 token/原始估算比例校准后续预估，避免 JSON/英文代码按字节/2 虚高 2~3 倍导致误停。 */
export function calibrateEstimatedTokens(estimatedTokens, calibPermille) {
  if (!validNumber(calibPermille) || calibPermille < CALIB_MIN_PERMILLE || calibPermille >= CALIB_MAX_PERMILLE) {
    return estimatedTokens;
  }
  return Math.ceil((estimatedTokens * calibPermille) / 1000);
}

/** 普通开发请求保守走目标模型；只有极短表层改动或用户显式标记才走备用。 */
export function chooseRoute(text) {
  const trimmed = text.trim();
  if (/^【本次目标】\s*\S/u.test(trimmed)) return 'target';
  if (/^【本次备用】\s*\S/u.test(trimmed)) return 'short';
  const substantive =
    /跨模块|系统设计|分阶段|完整实现|整体重构|重构|端到端|需求文档|详细设计|多阶段|排期|审视|评审|评估|分析|排查|优化|欠缺|不足|建议|方案|设计|架构|实现|功能|模块|测试|回归|修复|为什么|怎么回事|如何|对比|文档|总结|梳理|检查|诊断|升级|迁移|接入|开发|增加|新增|添加|创建|加上|分页|筛选|搜索|导出|圆桌|HANDOFF\.md|build|implement|create|add|feature|refactor|debug|review|optimize/iu;
  if (trimmed.length > 60 || trimmed.includes('\n') || substantive.test(trimmed)) return 'target';
  return 'short';
}

function validState(state) {
  const phaseValid = state?.route === 'short' ? phases.includes(state.phase) : state?.phase === phaseOf(state);
  const optionalNumbers = [
    state?.userTurns, state?.autoHandoffCount, state?.maxAutoHandoffs, state?.roundNumber,
    state?.handoffCount, state?.maxHandoffs, state?.maxRounds, state?.lastRawEstimated, state?.calibPermille,
    state?.targetAssistantRounds, state?.targetUserTurns,
  ].every(v => v === undefined || validNumber(v));
  const optionalBool = state?.autoHandoff === undefined || typeof state.autoHandoff === 'boolean';
  const optionalHalted = state?.halted === undefined || state.halted === 'limit' || state.halted === 'context';
  return state?.version === 1 && reference(state.model) && ['target', 'short'].includes(state.route) &&
    [state.calls, state.assistants, state.window, state.used].every(validNumber) && state.window > 0 &&
    state.assistants <= state.calls && phaseValid && ['estimated', 'measured'].includes(state.source) &&
    optionalNumbers && optionalBool && optionalHalted;
}

function maxAutoHandoffsOf(config) {
  const raw = config?.maxAutoHandoffs;
  if (raw === undefined) return DEFAULT_MAX_AUTO_HANDOFFS;
  return validNumber(raw) && raw <= 10 ? raw : DEFAULT_MAX_AUTO_HANDOFFS;
}

function maxHandoffsOf(config) {
  const raw = config?.maxHandoffs;
  if (raw === undefined) return DEFAULT_MAX_HANDOFFS;
  return validNumber(raw) && raw >= 1 && raw <= MAX_HANDOFFS_LIMIT ? raw : DEFAULT_MAX_HANDOFFS;
}

export function prepareSceneTurn({ text, config, previous, resumed, decision, source }) {
  const target = reference(config.targetModel);
  const backup = reference(config.authorizedShortModel);
  if (!target) return { deny: '请在插件配置中填写完整的目标模型 provider/model。' };
  if ((resumed || previous !== undefined) && !validState(previous)) {
    return { deny: '原会话计量缺失或损坏，请先核对历史，使用确认交接，不允许清零重发。' };
  }
  if (source && !validState(source.state)) return { deny: '无法核验接续来源计量。' };

  const autoHandoffEnabled = config.autoHandoff !== false;
  const maxAutoHandoffs = maxAutoHandoffsOf(config);
  const maxHandoffs = maxHandoffsOf(config);
  const maxRounds = maxRoundsOf(config);
  const targetAssistantRounds = targetAssistantRoundsOf(config);
  const targetUserTurns = targetUserTurnsOf(config);
  const previousPhase = previous ? phaseOf({ ...previous, maxRounds }) : undefined;
  const trimmedText = text.trimStart();
  const isAutoHandoff = !!source && trimmedText.startsWith(AUTO_HANDOFF_PREFIX);
  const isAutoContinue = !!previous && trimmedText.startsWith(AUTO_CONTINUE_PREFIX);
  if (isAutoContinue && previous?.route !== 'target') {
    return { deny: '仅目标模型场次支持自动继续当前会话。' };
  }
  const sourceHandoffCount = source
    ? (validNumber(source.state.handoffCount)
        ? source.state.handoffCount
        : Math.max(0, (validNumber(source.state.roundNumber) && source.state.roundNumber > 0 ? source.state.roundNumber : 1) - 1))
    : 0;
  const previousHandoffCount = previous
    ? (validNumber(previous.handoffCount)
        ? previous.handoffCount
        : Math.max(0, (validNumber(previous.roundNumber) && previous.roundNumber > 0 ? previous.roundNumber : 1) - 1))
    : 0;

  // 单链总交接次数限制：自动接棒、一键交接与手工草稿交接全部计入，防止自动化死循环。
  if (source && sourceHandoffCount >= maxHandoffs) {
    return { deny: `已达到单链最大交接次数（${maxHandoffs} 次），请提高配置或新建独立任务链。` };
  }

  // 自动接棒强校验：源场次必须达到交接最低主持人交互轮数，且未超出连续自动接棒上限。
  let nextAutoHandoffCount = previous?.autoHandoffCount ?? 0;
  const roundNumber = previous?.roundNumber ?? (source ? (source.state.roundNumber ?? 1) + 1 : 1);
  const handoffCount = previous ? previousHandoffCount : source ? sourceHandoffCount + 1 : 0;
  if (source) {
    if (isAutoHandoff) {
      const sourceUserTurns = source.state.userTurns ?? (source.state.calls > 0 ? 1 : 0);
      const minSourceUserTurns = handoffMinUserTurnsOf(source.state);
      if (source.state.route === 'target' && sourceUserTurns < minSourceUserTurns) {
        return { deny: `当前场次主持人交互不足 ${minSourceUserTurns} 轮，禁止自动开启下一场，请先在本场完成第 ${minSourceUserTurns} 轮确认。` };
      }
      const sourceAssistants = validNumber(source.state.assistants) ? source.state.assistants : 0;
      const minSourceAssistants = targetAssistantRoundsOf(source.state);
      if (source.state.route === 'target' && sourceAssistants < minSourceAssistants) {
        return { deny: `当前场次助手回复不足 ${minSourceAssistants} 轮，禁止自动开启下一场，请先在本场完成至少 ${minSourceAssistants} 轮助手回复。` };
      }
      const nextCount = (source.state.autoHandoffCount ?? 0) + 1;
      if (!autoHandoffEnabled || nextCount > maxAutoHandoffs) {
        return { deny: `已达到连续自动接棒上限（${maxAutoHandoffs} 场），请主持人核对后手工交接或新建会话。` };
      }
      nextAutoHandoffCount = nextCount;
    } else {
      // 人工确认的手工交接重置连续自动接棒计数。
      nextAutoHandoffCount = 0;
    }
  }

  // 手动/自动交接按源场次授权继续；普通新会话按文本选路。
  const route = previous?.route ?? source?.state.route ?? chooseRoute(text);
  if (route === 'short' && (!backup || provider(backup) === provider(target))) {
    return { deny: '请先授权不同供应商的备用模型；也可在新会话首条文字前明确加【本次目标】。' };
  }
  const model = route === 'short' ? backup : target;
  const configuredThinking = route === 'short' ? config.authorizedShortThinkingLevel : config.targetThinkingLevel;
  const selectedThinking = thinkingOf(configuredThinking);
  if (typeof configuredThinking === 'string' && configuredThinking.trim() && selectedThinking === undefined) {
    return { deny: '配置的思考强度无效，请清空或从模型支持的档位中选择。' };
  }
  if (source && source.state.model !== model) return { deny: '源模型授权已变化，未转发交接。' };
  if (previous && previous.model !== model) return { deny: '此会话绑定原授权模型，不能改发历史。请新建会话或恢复原配置。' };
  if (previous && /^【本次(?:目标|备用)】/u.test(trimmedText) && chooseRoute(text) !== previous.route) {
    return { deny: '此会话绑定原授权模型，不能改发历史。请新建会话或恢复原配置。' };
  }
  if (previous?.route === 'target' && previousPhase === '仅本地') {
    return { deny: '目标模型已到保护线，请使用本地交接整理。' };
  }
  const prevUserTurns = previous ? (previous.userTurns ?? (previous.calls > 0 ? 1 : 0)) : 0;
  // 若本场仍不足目标交互轮次，即使进入收口也放行后续主持人输入，避免锁死为不足交互的场次。
  if (previous?.route === 'target' && prevUserTurns >= targetUserTurns && !decision && ['收口', '最终交接'].includes(previousPhase) &&
      !/^(?:【收尾】|【自动继续】|继续验证|收尾|总结|交接|整理交接|完成验证)/u.test(trimmedText)) {
    return { deny: '本场圆桌已进入收口，只接受验证或交接纪要。新议题请确认后开启下一场。' };
  }

  const userTurns = prevUserTurns + (isAutoContinue ? 0 : 1);
  let state = previous
    ? { ...previous, userTurns, roundNumber, handoffCount, autoHandoff: autoHandoffEnabled, maxAutoHandoffs, maxHandoffs, maxRounds,
      targetAssistantRounds, targetUserTurns, phase: previousPhase }
    : {
        version: 1, route, model, calls: 0, assistants: 0, userTurns, roundNumber,
        autoHandoffCount: nextAutoHandoffCount,
        autoHandoff: autoHandoffEnabled,
        maxAutoHandoffs,
        handoffCount,
        maxHandoffs,
        maxRounds,
        targetAssistantRounds,
        targetUserTurns,
        ...(source ? { sourceSessionId: source.sessionId } : {}),
        window: route === 'target' ? TARGET_WINDOW : 1,
        used: 0,
        source: 'estimated',
        phase: phaseOf({ route, calls: 0, used: 0, window: route === 'target' ? TARGET_WINDOW : 1, maxRounds }),
      };
  function update(patch) {
    state = { ...state, ...patch };
    state.phase = phaseOf(state);
    return { state: { ...state } };
  }
  return {
    model,
    // 空配置明确重置热会话中的旧档位；工作台 Pi 默认 medium。
    thinkingLevel: selectedThinking ?? 'medium',
    effort: selectedThinking === undefined ? null : undefined,
    manualControl: route === 'target',
    systemPrompt: route === 'target'
      ? `圆桌会议（持续协作）：仅用文本和获准的工作区工具。\n${roundtableHandoffGuide(maxRounds, targetAssistantRounds, targetUserTurns)}`
      : '圆桌会议（持续协作短需求）：仅用文本和获准的工作区工具。直接完成当前小需求并说明实际验证结果；不要追加无关需求或伪造用户交互。备用 Provider 依照其自身调用与上下文策略。',
    hint() {
      const limit = maxRoundsOf(state);
      const thresholds = roundThresholdsOf(limit);
      const collect = thresholds[1][0];
      const final = thresholds[2][0];
      if (state.route === 'short') {
        return `【备用模型】${state.model}；目标模型 ${limit} 轮/220K 上限不适用。`;
      }
      const targetUsers = targetUserTurnsOf(state);
      const confirmRound = targetUsers === 2 ? '第 2 轮' : `第 ${targetUsers} 轮`;
      const turn1Wrap = state.userTurns < targetUsers &&
        (state.calls >= turn1WrapCallsOf(limit) || state.used * 100 >= state.window * TURN1_WRAP_PERCENT);
      let instruction = '';
      if (state.phase === '最终交接' || state.phase === '仅本地') {
        instruction = `已逼近 ${limit} 轮/220K 保护线：停止展开新工具链，立刻安全收尾、写入项目根目录 HANDOFF.md 纪要（零敏感信息）并给出接棒指令。`;
      } else if (state.phase === '收口') {
        instruction = `已达 ${collect}~${final} 轮或 176K~200K 上下文阈值：请立刻安全收尾、写入项目根目录 HANDOFF.md 纪要（零敏感信息），不扩大范围，输出下一场圆桌接棒提示。`;
      } else if (turn1Wrap) {
        instruction = `【请立刻阶段收口】本场仍是第 ${state.userTurns} 轮（每场须 ≥${targetUsers} 次主持人交互）：请停止继续发起新工具调用，立即基于现有发现整理清晰结论与方案选项回复主持人，并附「建议发送：…」具体短句供主持人确认后发送，等待主持人${confirmRound}拍板后再继续执行。`;
      } else if (state.phase === '预警') {
        instruction = `优先关键路径，准备在 ${collect}~${final} 轮或 176K~200K tokens 时按 HANDOFF.md 纪要规范收口交接。`;
      } else if (state.userTurns < targetUsers) {
        instruction = `本场第 ${state.userTurns} 轮（每场须 ≥${targetUsers} 次主持人交互）：完成必要调研/方案或首阶段后请主动停止调工具，输出阶段汇报请主持人确认后进入${confirmRound}。`;
      }
      // 同阶段内提示必须稳定：不要拼入 calls 等每请求递增的计数，否则宿主每请求
      // 注入最后一条 user 消息会打断上游 Prefix Cache，命中率会随工具循环持续下滑。
      return `【圆桌第 ${state.roundNumber} 场 · 目标模型】${state.model}；主持人第 ${state.userTurns} 轮，本场上限 ${limit} 次，${state.phase}。${instruction}`;
    },
    beforeRequest({ estimatedTokens, contextWindow }) {
      if (!validNumber(estimatedTokens) || !validNumber(contextWindow) || !contextWindow) throw new Error('无法核验预算');
      const window = route === 'target' ? Math.min(TARGET_WINDOW, contextWindow) : contextWindow;
      const calibrated = calibrateEstimatedTokens(estimatedTokens, state.calibPermille);
      const used = Math.max(calibrated, state.used);
      const next = { window, used, source: 'estimated', lastRawEstimated: estimatedTokens };
      const limit = maxRoundsOf(state);
      if (route === 'target' && (state.phase === '仅本地' || phaseOf({ ...state, ...next }) === '仅本地')) {
        return { ...update(next), stop: `目标模型已到 ${limit} 轮/220K 保护线，本次未发送。请按纪要交接至下一场圆桌。` };
      }
      // 备用模型只记本会话请求，不套用目标模型的轮次上限与 220K 上限。
      return update({ ...next, calls: state.calls + 1 });
    },
    onUserSteer() {
      // 运行中插话是用户主动追加的真实消息（随后由 Pi 投递或作为未投递插话落盘），逐条计入交互轮次。
      return update({ userTurns: state.userTurns + 1 });
    },
    expectedStop(message) {
      if (route !== 'target') return null;
      const kind = expectedStopKindOf(message);
      if (!kind) return null;
      return update({ halted: kind });
    },
    afterAssistant({ inputTokens, outputTokens }) {
      const measured = validNumber(inputTokens) && inputTokens > 0 && validNumber(outputTokens);
      if (!measured) return update({ assistants: state.assistants + 1 });
      const actualUsed = inputTokens + outputTokens;
      // 按本会话最新实测值校准估算比例（加 10% 保守余量并夹紧在 0.35~1.0），避免字节/2 长期高估 2.5 倍。
      const raw = state.lastRawEstimated;
      const calibPermille = validNumber(raw) && raw > 0
        ? Math.min(CALIB_MAX_PERMILLE, Math.max(CALIB_MIN_PERMILLE, Math.ceil((actualUsed * 1100) / raw)))
        : state.calibPermille;
      return update({
        assistants: state.assistants + 1,
        used: actualUsed,
        source: 'measured',
        ...(calibPermille !== undefined ? { calibPermille } : {}),
      });
    },
  };
}
