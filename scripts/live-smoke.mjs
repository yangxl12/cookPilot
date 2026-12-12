import { chromium } from '@playwright/test';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';

// Explicit opt-in command. At most one connection, recommendation, generation
// (plus up to two content repairs), question and adjustment. Never part of npm test.
const provider = 'https://api.deepseek.com';
async function loadTestKey() {
  const key = process.env.COOKPILOT_DEEPSEEK_KEY?.trim();
  if (key) return key;
  const config = JSON.parse(
    (await readFile('.local/model.json', 'utf8').catch(() => '{}')).replace(/^\uFEFF/, ''),
  );
  if (config.url && new URL(config.url).origin !== provider)
    throw new Error('真实测试仅支持 DeepSeek 官方接口，请单独指定 COOKPILOT_DEEPSEEK_KEY');
  return config.key?.trim();
}
const testKey = await loadTestKey();
if (!testKey) throw new Error('请先配置 COOKPILOT_DEEPSEEK_KEY 或 .local/model.json');
delete process.env.COOKPILOT_DEEPSEEK_KEY;
const browser = await chromium.launch({
  channel: process.env.CI ? undefined : 'chrome',
  headless: true,
});
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
});
const page = await context.newPage();
// Exercise credential lookup/export with a marker. The actual key only enters outgoing API headers.
const marker = 'cookpilot-live-test-marker';
await page.route('http://localhost:5173/__local-model', (route) =>
  route.fulfill({
    json: { name: 'DeepSeek Flash', url: provider, model: 'deepseek-flash', key: marker },
  }),
);
await page.route(`${provider}/**`, (route) => {
  const request = route.request();
  const headers = request.headers();
  if (
    request.method() !== 'POST' ||
    ![`${provider}/chat/completions`, `${provider}/v1/tools/search`].includes(request.url()) ||
    headers.authorization !== `Bearer ${marker}`
  )
    return route.abort();
  return route.continue({ headers: { ...headers, authorization: `Bearer ${testKey}` } });
});
const usage = [];
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('response', async (response) => {
  if (
    response.url().startsWith('https://api.deepseek.com/') &&
    response.request().method() === 'POST'
  ) {
    const body = await response.json().catch(() => ({}));
    const { responseEnd } = response.request().timing();
    usage.push({
      stage: response.url().endsWith('/tools/search') ? 'search' : 'model',
      status: response.status(),
      durationMs: responseEnd >= 0 ? Math.round(responseEnd) : undefined,
      model: body.model,
      usage: body.usage,
    });
  }
});
const summary = {
  origin: 'http://localhost:5173',
  browser: browser.version(),
  checks: [],
  usage,
  errors,
};
try {
  await page.goto(summary.origin);
  await page
    .getByRole('button', { name: 'DeepSeek Flash', exact: true })
    .waitFor({ timeout: 20000 });
  const connection = await page.evaluate(async () => {
    const { db } = await import('/src/storage/db.ts');
    const { testConnection } = await import('/src/services/ai/client.ts');
    const models = await db.models.toArray();
    const config = models[0];
    const credential = await db.credentials.get(config.id);
    return testConnection({ ...config, key: credential?.key ?? '' });
  });
  summary.checks.push({ check: 'real browser direct connection', result: connection });
  await page
    .getByRole('textbox', { name: '描述做菜需求' })
    .fill(
      '想做西红柿炒鸡蛋，番茄400g、鸡蛋3个，清淡，不放辣椒，家里有盐、油和葱，只推荐这一道菜。',
    );
  await page.getByRole('button', { name: '发送消息' }).click();
  const candidate = page
    .locator('.recommendation')
    .filter({ has: page.getByRole('heading', { name: /西红柿炒鸡蛋|番茄炒蛋|番茄炒鸡蛋/ }) })
    .first();
  await candidate
    .getByRole('button', { name: '生成菜谱', exact: true })
    .waitFor({ timeout: 90000 });
  summary.checks.push({
    check: 'real recommendation',
    result: await candidate.locator('h2').innerText(),
  });
  await candidate.getByRole('button', { name: '生成菜谱', exact: true }).click();
  await page.getByRole('heading', { name: '准备好，再开火' }).waitFor({ timeout: 180000 });
  const saved = await page.evaluate(async () => {
    const { db } = await import('/src/storage/db.ts');
    const versions = await db.versions.toArray();
    const sessions = await db.sessions.toArray();
    return {
      version: versions[0],
      sessionId: sessions[0].id,
      counts: {
        recipes: await db.recipes.count(),
        versions: versions.length,
        sessions: sessions.length,
      },
    };
  });
  summary.checks.push({
    check: 'real generation, strict validation and atomic save',
    result: saved.counts,
  });
  await mkdir('.local/screenshots', { recursive: true });
  await writeFile('.local/live-content.json', JSON.stringify(saved.version.content, null, 2));
  await page.getByRole('button', { name: '跳转第 1 步', exact: true }).click();
  await page.reload();
  await page.getByRole('button', { name: '跳转第 1 步', exact: true }).waitFor();
  summary.checks.push({
    check: 'refresh preserves card',
    result: await page
      .getByRole('button', { name: '跳转第 1 步', exact: true })
      .getAttribute('aria-current'),
  });
  await page.getByRole('button', { name: '问问 AI', exact: true }).click();
  await page
    .getByRole('textbox', { name: '烹饪问题' })
    .fill('我还没有开始做。鸡蛋怎么判断已经炒熟？');
  await page.getByRole('button', { name: '发送烹饪问题' }).click();
  await page.waitForFunction(
    async () => {
      const { db } = await import('/src/storage/db.ts');
      return (await db.cookingMessages.toArray()).some((m) => m.role === 'assistant');
    },
    null,
    { timeout: 90000 },
  );
  summary.checks.push({
    check: 'real cooking question',
    result: 'saved in session-specific conversation',
  });
  await page.getByRole('button', { name: '确认实际执行进度' }).click();
  await page.getByRole('button', { name: '确认这些进度' }).click();
  await page
    .getByRole('textbox', { name: '烹饪问题' })
    .fill(
      '确认还没开始做，所有材料都还没使用。请把盐的总量减半，保持其他食材、用量和步骤不变，提出调整让我确认。',
    );
  await page.getByRole('button', { name: '发送烹饪问题' }).click();
  await page.getByRole('button', { name: '确认更新本次做法' }).waitFor({ timeout: 90000 });
  await page.getByRole('button', { name: '确认更新本次做法' }).click();
  await page.getByText('已应用', { exact: true }).waitFor();
  summary.checks.push({ check: 'real adjustment confirmed, new version', result: 'applied' });
  const final = await page.evaluate(async () => {
    const { db } = await import('/src/storage/db.ts');
    const { exportData } = await import('/src/storage/repository.ts');
    const output = await exportData();
    const credentials = await db.credentials.toArray();
    return {
      versions: await db.versions.count(),
      secretExcluded:
        credentials.length === 1 && !!credentials[0].key && !output.includes(credentials[0].key),
    };
  });
  if (final.versions !== 2 || !final.secretExcluded || errors.length)
    throw new Error('Final invariant check failed');
  summary.checks.push({ check: 'version history and export excludes Key', result: final });
  await page.getByRole('button', { name: '关闭弹窗' }).click();
  await page.getByRole('button', { name: '跳转准备卡片' }).click();
  await page.getByRole('button', { name: '跳转准备卡片' }).getAttribute('aria-current');
  await page.waitForFunction(
    () =>
      document.querySelector('[aria-label="跳转准备卡片"]')?.getAttribute('aria-current') ===
      'step',
  );
  await page.screenshot({ path: '.local/screenshots/live-guide.png', fullPage: true });
  await mkdir('.local', { recursive: true });
  summary.success = true;
} catch (error) {
  summary.success = false;
  summary.error = error.message;
  await mkdir('.local/screenshots', { recursive: true });
  await page
    .screenshot({ path: '.local/screenshots/live-failure.png', fullPage: true })
    .catch(() => undefined);
  process.exitCode = 1;
} finally {
  const redact = (_, value) =>
    typeof value === 'string' ? value.replaceAll(testKey, '[redacted]') : value;
  await writeFile('.local/live-summary.json', JSON.stringify(summary, redact, 2));
  await appendFile(
    '.local/live-runs.jsonl',
    `${JSON.stringify({ timestamp: new Date().toISOString(), ...summary }, redact)}\n`,
  );
  console.log(JSON.stringify(summary, redact, 2));
  await browser.close();
}
