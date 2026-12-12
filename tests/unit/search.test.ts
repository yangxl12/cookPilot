import { afterEach, expect, it, vi } from 'vitest';
import {
  canSearch,
  cookingSearchQuery,
  referenceBlock,
  search,
} from '../../src/services/ai/search';

const model = {
  id: 'test',
  name: 'test',
  model: 'deepseek-flash',
  url: 'https://api.deepseek.com',
  key: 'private-test-key',
};
const payload = (results: unknown) => new Response(JSON.stringify({ results }), { status: 200 });
afterEach(() => vi.unstubAllGlobals());

it.each([
  ['https://api.deepseek.com', 'https://api.deepseek.com/v1/tools/search'],
  ['https://api.deepseek.com/', 'https://api.deepseek.com/v1/tools/search'],
  ['https://api.deepseek.com/v1', 'https://api.deepseek.com/v1/tools/search'],
  ['https://api.deepseek.com/v1/chat/completions', 'https://api.deepseek.com/v1/tools/search'],
])('%s 使用固定的官方搜索地址', async (base, expected) => {
  const fetcher = vi.fn().mockResolvedValue(payload([]));
  vi.stubGlobal('fetch', fetcher);
  await search({ ...model, url: base }, '番茄炒蛋');
  expect(fetcher.mock.calls[0][0]).toBe(expected);
});

it('只有官方接口且带 Key 时才启用搜索，第三方不占用额度', async () => {
  expect(canSearch(model)).toBe(true);
  expect(canSearch({ ...model, url: 'https://example.com/v1' })).toBe(false);
  expect(canSearch({ ...model, key: '  ' })).toBe(false);
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  expect(await search({ ...model, url: 'https://example.com/v1' }, '宫保鸡丁')).toEqual([]);
  expect(fetcher).not.toHaveBeenCalled();
});

it('请求只取摘要，不抓正文', async () => {
  const fetcher = vi.fn().mockResolvedValue(payload([]));
  vi.stubGlobal('fetch', fetcher);
  await search(model, '  宫保鸡丁 做法  ', { count: 4 });
  const [url, init] = fetcher.mock.calls[0];
  expect(url).toBe('https://api.deepseek.com/v1/tools/search');
  expect(init.headers.Authorization).toBe(`Bearer ${model.key}`);
  expect(JSON.parse(init.body)).toEqual({
    query: '宫保鸡丁 做法',
    count: 4,
    need_content: false,
  });
});

it('丢弃没有正文或不是网页的条目，摘要清理 Markdown 并截断', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      payload([
        { title: 'A', url: 'https://a.example/1', summary: '做法一' },
        { title: 'B', url: 'javascript:alert(1)', summary: '坏链接' },
        { title: 'C', url: 'https://c.example/3', summary: '', snippet: '短摘要' },
        { title: 'D', url: 'https://d.example/4', summary: '   ' },
        {
          title: 'E',
          url: 'https://e.example/5',
          summary: `# 标题\n\n**鸡腿肉** 120 克，[参考](https://x.example)\n\n${'长'.repeat(800)}`,
        },
        { url: 'https://f.example/6', summary: '无标题' },
      ]),
    ),
  );
  const references = await search(model, '宫保鸡丁');
  expect(references.map((r) => r.title)).toEqual(['A', 'C', 'E', 'f.example']);
  expect(references[1].summary).toBe('短摘要');
  expect(references[2].summary.startsWith('标题\n鸡腿肉 120 克，参考\n长')).toBe(true);
  expect(references[2].summary).toHaveLength(601);
  expect(references[2].summary.endsWith('…')).toBe(true);
});

it('搜索失败或返回异常结构时静默降级，不影响生成', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 500 })));
  expect(await search(model, '宫保鸡丁')).toEqual([]);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not json', { status: 200 })));
  expect(await search(model, '宫保鸡丁')).toEqual([]);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
  expect(await search(model, '宫保鸡丁')).toEqual([]);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"results":{}}')));
  expect(await search(model, '宫保鸡丁')).toEqual([]);
});

it('用户取消时抛出取消错误而不是假装没有参考', async () => {
  const controller = new AbortController();
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) =>
            init.signal?.addEventListener('abort', () =>
              reject(new DOMException('请求已取消', 'AbortError')),
            ),
          ),
      ),
  );
  const pending = search(model, '宫保鸡丁', { signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toThrow('请求已取消');
});

it('参考块为空时不污染提示词', () => {
  expect(referenceBlock([])).toBe('');
  const block = referenceBlock([
    { title: 'A', url: 'https://a.example', summary: '做法一', score: 2 },
  ]);
  expect(block).toContain('1. A：做法一');
  expect(block).toContain('不要把网址写进输出');
});

it('按 rerank 分数丢弃弱相关，未知分数不过滤', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async () =>
      payload([
        { title: '相关', url: 'https://a.example/1', summary: '正文', rerank_score: 2.4 },
        { title: '边缘', url: 'https://b.example/2', summary: '正文', rerank_score: 0.8 },
        { title: '未知', url: 'https://c.example/3', summary: '正文' },
      ]),
    ),
  );
  const all = await search(model, '宫保鸡丁');
  expect(all.map((r) => [r.title, r.score])).toEqual([
    ['相关', 2.4],
    ['边缘', 0.8],
    ['未知', -1],
  ]);
  const strong = await search(model, '宫保鸡丁', { minScore: 1.5, maxChars: 2 });
  expect(strong.map((r) => r.title)).toEqual(['相关', '未知']);
  expect(strong[0].summary).toBe('正文');
});

it('普通操作直接走当前菜谱，品牌、营养或明确查证才检索', () => {
  expect(cookingSearchQuery('锅里的鸡蛋接下来怎么炒？')).toBe('');
  expect(cookingSearchQuery('请查一下这个品牌的营养标签')).toBe('请查一下这个品牌的营养标签');
});

it('过滤无法引用的网页、重复摘要与未评级结果', async () => {
  const row = { title: '品牌说明', summary: '来自品牌', rerank_score: 2 };
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      payload([
        { ...row, url: 'https://a.example/label#detail' },
        { ...row, url: 'https://a.example/label' },
        { ...row, url: 'https://user:pass@a.example/label' },
        { ...row, url: 'https://a.example/unrated', rerank_score: null },
      ]),
    ),
  );
  const references = await search(model, '品牌说明', { minScore: 1.5, requireScore: true });
  expect(references.map(({ url }) => url)).toEqual(['https://a.example/label']);
});

it('Search API 同时保留菜名与原问题，按 Unicode 字符截取并限制条数', async () => {
  const fetcher = vi.fn().mockResolvedValue(payload([]));
  vi.stubGlobal('fetch', fetcher);
  const originalQuestion = '🍅'.repeat(130);
  await search(model, '炒蛋 ' + originalQuestion, { originalQuestion, count: 100 });
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({
    query: '炒蛋 ' + '🍅'.repeat(125),
    ori_question: '🍅'.repeat(128),
    count: 50,
    need_content: false,
  });
});
