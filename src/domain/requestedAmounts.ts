import type { Content } from './schema';

const namesByIngredient = [
  ['番茄', '西红柿'],
  ['鸡蛋', '鲜鸡蛋'],
  ['鸡胸肉', '鸡胸'],
  ['猪肉', '猪瘦肉', '瘦猪肉'],
  ['土豆', '马铃薯', '洋芋'],
  ['胡萝卜', '红萝卜'],
  ['圆白菜', '卷心菜', '包菜'],
  ['西葫芦', '角瓜'],
  ['玉米淀粉', '玉米生粉'],
  ['白糖', '白砂糖'],
  ['盐', '食盐'],
  ['生抽', '生抽酱油'],
  ['小葱', '香葱'],
  ['大蒜', '蒜头', '蒜'],
  ['生姜', '鲜姜', '姜'],
  ['食用油', '植物油'],
] as const;

const number = '(\\d+(?:\\.\\d+)?|半|[一二两三四五六七八九十]{1,3})';
const unit =
  '(千克|公斤|毫升|公升|汤匙|大勺|茶匙|小勺|kg|ml|g|l|斤|两|克|升|个|根|片|只|条|颗|块|枚|瓣)(?![a-z])';
const digits = '一二三四五六七八九';

function readNumber(value: string) {
  if (value === '半') return 0.5;
  if (value === '两') return 2;
  if (value.includes('十')) {
    const [tens, ones] = value.split('十');
    return (tens ? digits.indexOf(tens) + 1 : 1) * 10 + (ones ? digits.indexOf(ones) + 1 : 0);
  }
  return value.length === 1 && digits.includes(value) ? digits.indexOf(value) + 1 : Number(value);
}

function normalized(quantity: number, unit: string): [number, string] {
  switch (unit.toLowerCase()) {
    case 'kg':
    case '千克':
    case '公斤':
      return [quantity * 1000, 'g'];
    case '斤':
      return [quantity * 500, 'g'];
    case '两':
      return [quantity * 50, 'g'];
    case '克':
      return [quantity, 'g'];
    case 'l':
    case '升':
    case '公升':
      return [quantity * 1000, 'ml'];
    case '毫升':
      return [quantity, 'ml'];
    case '枚':
      return [quantity, '个'];
    case '大勺':
      return [quantity, '汤匙'];
    case '小勺':
      return [quantity, '茶匙'];
    default:
      return [quantity, unit.toLowerCase()];
  }
}

export function requestedAmountConflict(content: Content, userText: string): string {
  if (!userText) return '';
  const names = new Map<string, string>();
  for (const aliases of namesByIngredient)
    for (const alias of aliases) names.set(alias, aliases[0]);
  for (const ingredient of content.ingredients)
    if (!names.has(ingredient.name)) names.set(ingredient.name, ingredient.name);
  const choices = [...names.keys()]
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  if (!choices) return '';

  const after = new RegExp(
    `(${choices})\\s*(?:想用|改成|改为|改用|换成|减至|减到|增加到|用|是|有|[:：])?\\s*(?:约|大约)?\\s*${number}\\s*${unit}`,
    'giu',
  );
  const before = new RegExp(`(?<![\\d.])${number}\\s*${unit}\\s*(?:的)?\\s*(${choices})`, 'giu');
  const text = userText.normalize('NFKC');
  const afterName = [...text.matchAll(after)].map((match) => {
    const [phrase, name, quantity, unit] = match;
    return { name, quantity, unit, index: match.index, end: match.index + phrase.length };
  });
  const beforeName = [...text.matchAll(before)]
    .filter(
      (match) => !afterName.some(({ index, end }) => match.index >= index && match.index < end),
    )
    .map((match) => {
      const [, quantity, unit, name] = match;
      return { name, quantity, unit, index: match.index };
    });
  const matches = [...afterName, ...beforeName].sort((a, b) => a.index - b.index);
  const latest = new Map(matches.map((match) => [names.get(match.name) ?? match.name, match]));

  for (const [key, { name, quantity, unit }] of latest) {
    const value = readNumber(quantity);
    if (!Number.isFinite(value) || value <= 0) continue;
    const ingredient = content.ingredients.find((i) => (names.get(i.name) ?? i.name) === key);
    if (ingredient?.quantity == null) return `缺少本次指定的用量：${name} ${quantity}${unit}`;
    const [expected, expectedUnit] = normalized(value, unit);
    const [actual, actualUnit] = normalized(ingredient.quantity, ingredient.unit);
    if (expectedUnit !== actualUnit || Math.abs(expected - actual) > 0.01)
      return `${name} 未遵守本次明确用量 ${quantity}${unit}`;
  }
  return '';
}
