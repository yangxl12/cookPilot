import { requestedAmountConflict } from './requestedAmounts';
import {
  contentSchema,
  type Content,
  type Preferences,
  type ProposalPatch,
  type CookingSession,
  type Timer,
} from './schema';

export { normalizeName, identity, nameMatches } from './names';
const allergyPattern = /(?:对)?([\p{Script=Han}a-z、/与和及]+?)(?:会|有|严重)?过敏/iu;
const listSeparator = /[、,，;；\s/]+|以及|和|与|及/;
const noAllergy = /不过敏|无过敏|没有过敏|无忌口|没有忌口/;
const clauseSeparator = /[，。；！\n,;!]+|但是?|不过(?!敏)/;
const cookwareName =
  '电压力锅|压力锅|高压锅|空气炸锅|电饭煲|电饭锅|平底锅|微波炉|砂锅|炒锅|汤锅|蒸锅|煎锅|烤箱';
const recognizedCookware = new RegExp(cookwareName, 'g');
const cookwareList = new RegExp(
  `^(?:一个|一口|一台)?\\s*(${cookwareName})((?:\\s*(?:[、/＋+]|和|或|与)\\s*(?:${cookwareName}))*)`,
);

function avoidanceTerms(text: string): string[] {
  return text
    .split(clauseSeparator)
    .flatMap((clause) => clause.split(listSeparator))
    .filter((term) => !noAllergy.test(term) && !/(?:不|没)对.*过敏/.test(term))
    .map((term) => term.match(allergyPattern)?.[1] ?? term)
    .map((term) =>
      term
        .trim()
        .replace(
          /^(?:我家人对|(?:我家|家里)?(?:孩子|宝宝|小孩|家人|老人|小朋友)(?:对)?|我们对|我对|我有|我是|我|对|不吃|不能吃|忌口是|忌口|避免|不要|不放|不加|不含|任何|所有|[:：])+/u,
          '',
        )
        .toLowerCase(),
    )
    .filter(Boolean);
}

export function mergeAvoidances(...values: (string | undefined)[]) {
  return [
    ...new Set(
      values
        .flatMap((value) => value?.split('、') ?? [])
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ].join('、');
}

export function effectivePreferences(preferences: Preferences, userText: string): Preferences {
  const clauses = userText.split(clauseSeparator);
  const terms = clauses.flatMap((clause) => {
    if (clause.includes('过敏')) return avoidanceTerms(clause);
    const match = clause.match(
      /(?:不吃|不能吃|不放|不加|不要|避免|忌口是|忌口[:：]?)\s*([\p{Script=Han}a-z、/]+)/iu,
    );
    return match ? avoidanceTerms(match[1]) : [];
  });
  const explicit = [...new Set(terms)];
  let cookware = preferences.cookware;
  for (const clause of clauses) {
    const restriction = clause.match(/(?:只(?:能)?(?:可)?用|仅(?:限|可)?用|只有)\s*(.*)/);
    const match = restriction?.[1].match(cookwareList);
    if (match) cookware = [match[1], ...(match[2].match(recognizedCookware) ?? [])];
  }
  return {
    ...preferences,
    cookware,
    avoidances: [preferences.avoidances, ...explicit].filter(Boolean).join('、'),
  };
}

const dairy = [
  '乳制品',
  '牛奶',
  '鲜奶',
  '奶粉',
  '乳清',
  '酪蛋白',
  '奶油',
  '黄油',
  '奶酪',
  '芝士',
  '酸奶',
  '炼乳',
];
const eggs = ['鸡蛋', '鸭蛋', '鹌鹑蛋', '蛋液', '蛋清', '蛋黄', '蛋白粉', '美乃滋', '蛋黄酱'];
const shellfish = ['虾', '蟹', '龙虾', '贝', '蛤', '蚝', '牡蛎', '鲍', '扇贝', '干贝', '鱿鱼'];
const families: Record<string, readonly string[]> = {
  花生: ['花生', '落花生'],
  坚果: ['花生', '核桃', '腰果', '杏仁', '榛子', '开心果', '巴旦木', '碧根果', '夏威夷果', '坚果'],
  海鲜: ['鱼', ...shellfish],
  甲壳类: ['虾', '蟹', '龙虾'],
  贝类: ['贝', '蛤', '蚝', '牡蛎', '鲍'],
  乳制品: dairy,
  牛奶: dairy,
  奶制品: dairy,
  乳蛋白: dairy,
  牛奶蛋白: dairy,
  鸡蛋: eggs,
  蛋类: eggs,
  小麦: ['小麦', '面粉', '面条', '面包', '麦麸', '生抽', '酱油'],
  麸质: ['小麦', '面粉', '面条', '面包', '大麦', '黑麦', '麦麸', '生抽', '酱油'],
  辣: ['辣', '豆瓣酱', '咖喱'],
  辣椒: ['辣椒', '辣酱', '辣油', '辣豆瓣酱', '小米辣', '朝天椒', '线椒'],
  大豆: [
    '大豆',
    '黄豆',
    '豆腐',
    '豆干',
    '豆浆',
    '豆豉',
    '腐竹',
    '豆皮',
    '生抽',
    '老抽',
    '酱油',
    '豆瓣酱',
    '味噌',
  ],
  芝麻: ['芝麻', '香油', '麻油', '麻酱'],
};

export function restrictionConflict(content: Content, preferences: Preferences): string {
  const terms = avoidanceTerms(preferences.avoidances);
  if (!terms.length) return '';
  const words = terms.flatMap((term) => (Object.hasOwn(families, term) ? families[term] : [term]));
  const hits = content.ingredients
    .filter(({ name }) => words.some((word) => name.toLowerCase().includes(word)))
    .map(({ name }) => name);
  return hits.length
    ? `与当前忌口冲突：${[...new Set(hits)].join('、')}。请选其他菜，或核对通用设置。`
    : '';
}
export function validateContent(input: unknown, preferences?: Preferences, strict = true): Content {
  const content = contentSchema.parse(input);
  const problems: string[] = [];
  const ingredients = new Map(content.ingredients.map((i) => [i.id, i]));
  if (ingredients.size !== content.ingredients.length) problems.push('食材 ID 重复');
  for (const list of [content.prep, content.steps])
    if (new Set(list.map((s) => s.id)).size !== list.length) problems.push('备菜或步骤 ID 重复');
  const consumed = new Map<string, number>();
  for (const action of [...content.prep, ...content.steps]) {
    if (new Set(action.uses.map((u) => u.ingredientId)).size !== action.uses.length)
      problems.push(`${action.id} 重复引用食材`);
    for (const use of action.uses) {
      if (!ingredients.has(use.ingredientId)) problems.push(`不存在的食材 ${use.ingredientId}`);
      consumed.set(use.ingredientId, (consumed.get(use.ingredientId) ?? 0) + use.fraction);
      if (strict && use.fraction > 0 && !action.action.includes(`{{${use.ingredientId}}}`))
        problems.push(`${action.id} 的用量必须通过 {{${use.ingredientId}}} 引用`);
    }
    for (const match of action.action.matchAll(/\{\{([^}]+)\}\}/g))
      if (!action.uses.some((u) => u.ingredientId === match[1]))
        problems.push(`${action.id} 的文字引用缺少用量表`);
    if (
      strict &&
      /(?:\d+(?:\.\d+)?|[一二两三四五六七八九十半]+)\s*(?:kg\b|g\b|ml\b|千克|公斤|克(?!力)|毫升|茶匙|汤匙|大勺|小勺)/i.test(
        action.action.normalize('NFKC'),
      )
    )
      problems.push(`${action.id} 不得硬编码食材用量，使用占位引用`);
  }
  if (strict)
    for (const ingredient of content.ingredients) {
      if (Math.abs((consumed.get(ingredient.id) ?? 0) - 1) > 0.001) {
        const allocations = [...content.prep, ...content.steps].flatMap((action) =>
          action.uses
            .filter((use) => use.ingredientId === ingredient.id && use.fraction > 0)
            .map((use) => `${action.id}=${use.fraction}`),
        );
        problems.push(
          `${ingredient.name} 用量分配之和不等于 1（当前 ${consumed.get(ingredient.id) ?? 0}；${allocations.join('，') || '未分配'}）`,
        );
      }
      if (ingredient.quantity === null && !ingredient.amountText.trim())
        problems.push(`${ingredient.name} 缺少定性用量说明`);
      if (ingredient.quantity !== null && !ingredient.unit.trim())
        problems.push(`${ingredient.name} 缺少计量单位`);
    }
  const before = new Set<string>();
  for (const step of content.steps) {
    if (step.dependsOn.some((id) => !before.has(id)))
      problems.push(`${step.id} 依赖不存在或顺序错误`);
    before.add(step.id);
  }
  if (preferences) {
    const conflict = restrictionConflict(content, preferences);
    if (conflict) problems.push(conflict);
    if (cookwareConflict(content, preferences)) problems.push('所需锅具与现有锅具不匹配');
  }
  if (problems.length) throw new Error(problems.slice(0, 12).join('；'));
  return content;
}
export function cookwareConflict(content: Content, preferences: Preferences): boolean {
  if (!preferences.cookware.length) return false;
  const tools = (name: string) =>
    (name.match(recognizedCookware) ?? [name.trim()]).map((tool) =>
      tool.replace(/^(电饭锅|高压锅)$/, (_, alias: string) =>
        alias === '电饭锅' ? '电饭煲' : '压力锅',
      ),
    );
  const available = new Set(preferences.cookware.flatMap(tools));
  return content.cookware
    .flatMap((entry) => entry.split(/[、/＋+，,]|和|与/).flatMap(tools))
    .some(
      (tool) =>
        !/^(?:无需加热|无需锅具|[大小]?碗|拌菜碗|盘子?|[菜厨]刀|砧板|案板|筷子|勺子|滤网|漏勺)$/.test(
          tool,
        ) && !available.has(tool),
    );
}

export function validateRequestedAmounts(content: Content, userText: string): Content {
  const conflict = requestedAmountConflict(content, userText);
  if (conflict) throw new Error(conflict);
  return content;
}
export function matchesRecipeRequest(
  content: Content,
  preferences: Preferences,
  requirements: string,
) {
  return !cookwareConflict(content, preferences) && !requestedAmountConflict(content, requirements);
}
export { ingredientAmount, renderAction, contentSearchText } from './contentText';
export function applyPatch(
  content: Content,
  patch: ProposalPatch,
  session: CookingSession,
  strict = true,
): Content {
  if (!strict && patch.ingredients.length)
    throw new Error('原文菜谱的用量尚未拆分，不能直接调整总用量；可询问当前操作建议');
  const completed = new Set(session.execution.map((e) => `${e.targetType}:${e.targetId}`));
  for (const values of [patch.steps, patch.prep, patch.ingredients]) {
    if (new Set(values.map((v) => v.id)).size !== values.length)
      throw new Error('调整提案含有重复的目标 ID');
  }
  for (const [kind, replacements, originals] of [
    ['step', patch.steps, content.steps],
    ['prep', patch.prep, content.prep],
  ] as const) {
    for (const replacement of replacements) {
      const original = originals.find((s) => s.id === replacement.id);
      if (!original) throw new Error('调整只能引用原有步骤 ID');
      if (
        'dependsOn' in replacement &&
        'dependsOn' in original &&
        (replacement.dependsOn.length !== original.dependsOn.length ||
          original.dependsOn.some((id) => !replacement.dependsOn.includes(id)))
      )
        throw new Error('调整不能更改步骤依赖');
      if (completed.has(`${kind}:${replacement.id}`)) throw new Error('不能修改已明确执行的内容');
    }
  }
  const consumedIds = new Set(
    [
      ...content.prep.filter((p) => completed.has(`prep:${p.id}`)),
      ...content.steps.filter((p) => completed.has(`step:${p.id}`)),
    ].flatMap((p) => p.uses.filter((u) => u.fraction > 0).map((u) => u.ingredientId)),
  );
  for (const ingredient of patch.ingredients) {
    const original = content.ingredients.find((i) => i.id === ingredient.id);
    if (!original) throw new Error('首版调整不允许新增食材，请选择现有材料');
    if (consumedIds.has(ingredient.id) && JSON.stringify(original) !== JSON.stringify(ingredient))
      throw new Error('已经使用的食材用量不可改写');
    if (ingredient.name !== original.name) throw new Error('调整不能把原有食材替换成其他食材');
  }
  if (
    !patch.steps.length &&
    !patch.prep.length &&
    !patch.ingredients.length &&
    !patch.keyPoints?.length
  )
    throw new Error('调整提案没有变更');
  const updated = validateContent(
    {
      ...content,
      ingredients: content.ingredients.map(
        (i) => patch.ingredients.find((p) => p.id === i.id) ?? i,
      ),
      prep: content.prep.map((i) => patch.prep.find((p) => p.id === i.id) ?? i),
      steps: content.steps.map((i) => patch.steps.find((p) => p.id === i.id) ?? i),
      keyPoints: patch.keyPoints ?? content.keyPoints,
    },
    undefined,
    strict,
  );
  if (JSON.stringify(updated) === JSON.stringify(contentSchema.parse(content)))
    throw new Error('调整提案没有变更');
  return updated;
}
export const timerRemaining = (timer: Timer, time = Date.now()) =>
  timer.status === 'running' && timer.deadline !== null
    ? Math.max(0, Math.ceil((timer.deadline - time) / 1000))
    : timer.status === 'done'
      ? 0
      : timer.remaining;
export const formatTime = (seconds: number) =>
  `${Math.floor(seconds / 60)
    .toString()
    .padStart(2, '0')}:${Math.max(0, seconds % 60)
    .toString()
    .padStart(2, '0')}`;
export const isExpired = (lastSentAt: number, time = Date.now()) =>
  time - lastSentAt > 30 * 24 * 60 * 60 * 1000;
export function historyGroup(time: number): string {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  if (time >= date.getTime()) return '今天';
  if (time >= date.getTime() - 86400000) return '昨天';
  return time >= Date.now() - 7 * 86400000 ? '近 7 天' : '近 30 天';
}
