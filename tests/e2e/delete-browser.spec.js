import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { startService, stopService } from '../helpers/service.js';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
const FIXTURE_B = path.resolve('tests/fixtures/sample-b.pdf');

/**
 * Issue #11 浏览器级用例：书库删除按钮 + 确认交互（取消零操作保留文档与成果；
 * 确认后书库无该文档）+ 重开书库仍无该文档。删除不依赖解析服务（未配置即可
 * 走通导入/删除/列表），成果落盘核对直接读服务数据目录。
 */
test.describe.configure({ mode: 'serial' });

let service;

test.beforeAll(async () => {
  service = await startService();
});

test.afterAll(async () => {
  await stopService(service);
});

function docPaths(id) {
  return {
    pdf: path.join(service.dataDir, 'library', `${id}.pdf`),
    progressFile: path.join(service.dataDir, 'progress', `${id}.json`),
    documentsFile: path.join(service.dataDir, 'documents.json'),
  };
}

async function openLibrary(page) {
  await page.goto(`${service.base}/`);
  await expect(page.locator('#view-library')).toBeVisible();
}

test('删除前要求确认：对话框说明删除范围；取消时零请求、文档与成果保留', async ({ page }) => {
  await openLibrary(page);
  await page.setInputFiles('#import-input', [FIXTURE_A, FIXTURE_B]);
  await expect(page.locator('#library-tbody tr')).toHaveCount(2);

  const docAId = await page.evaluate(async (base) => {
    const res = await fetch(`${base}/api/documents`);
    const { documents } = await res.json();
    return documents.find((d) => d.name === 'sample-a.pdf').id;
  }, service.base);

  // 跟踪 DELETE 请求：取消删除不得发出任何删除请求（零写入）。
  const deleteRequests = [];
  page.on('request', (req) => {
    if (req.method() === 'DELETE') deleteRequests.push(req.url());
  });

  const row = page.locator('#library-tbody tr', { hasText: 'sample-a.pdf' });
  await row.locator('button[data-doc-delete]').click();
  const dialog = page.locator('#delete-dialog');
  await expect(dialog).toBeVisible();
  // 确认对话框说明删除范围：文档名 + 书库副本/成果清单 + 源文件不受影响。
  await expect(dialog).toContainText('sample-a.pdf');
  await expect(dialog).toContainText('解析结果、译文与阅读位置');
  await expect(dialog).toContainText('源文件不受影响');

  // 取消：对话框关闭，零请求、零写入，文档与成果原样保留。
  await dialog.locator('button[value="cancel"]').click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#library-tbody tr')).toHaveCount(2);
  await expect(row).toBeVisible();
  expect(deleteRequests).toEqual([]);
  const documents = await (await page.request.get(`${service.base}/api/documents`)).json();
  expect(documents.documents.map((d) => d.id)).toContain(docAId);
  expect(fs.existsSync(docPaths(docAId).pdf)).toBe(true);
  expect(fs.existsSync(docPaths(docAId).documentsFile)).toBe(true);
});

test('确认删除后书库无该文档：行移除、状态提示、磁盘成果与元数据移除', async ({ page }) => {
  await openLibrary(page);
  const docAId = await page.evaluate(async (base) => {
    const res = await fetch(`${base}/api/documents`);
    const { documents } = await res.json();
    return documents.find((d) => d.name === 'sample-a.pdf').id;
  }, service.base);

  const row = page.locator('#library-tbody tr', { hasText: 'sample-a.pdf' });
  await row.locator('button[data-doc-delete]').click();
  const dialog = page.locator('#delete-dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('#delete-confirm').click();

  // 书库无该文档：行移除、其余文档保留、状态提示已删除。
  await expect(dialog).toBeHidden();
  await expect(page.locator('#library-tbody tr')).toHaveCount(1);
  await expect(page.locator('#library-tbody tr', { hasText: 'sample-b.pdf' })).toBeVisible();
  await expect(page.locator('#import-status')).toContainText('已删除');
  await expect(page.locator('#import-status')).toContainText('sample-a.pdf');

  // 服务端核对：列表/元数据端点 404，磁盘副本与元数据条目移除。
  const documents = await (await page.request.get(`${service.base}/api/documents`)).json();
  expect(documents.documents.map((d) => d.id)).not.toContain(docAId);
  expect((await page.request.get(`${service.base}/api/documents/${docAId}`)).status()).toBe(404);
  expect(fs.existsSync(docPaths(docAId).pdf)).toBe(false);
  expect(fs.existsSync(docPaths(docAId).progressFile)).toBe(false);
  const onDisk = JSON.parse(fs.readFileSync(docPaths(docAId).documentsFile, 'utf8'));
  expect(onDisk[docAId]).toBeUndefined();
});

test('重开书库（重新加载页面）仍无该文档：删除是持久化的', async ({ page }) => {
  // 全新浏览器会话重新打开书库（等价重开）：已删文档不再出现。
  await openLibrary(page);
  await expect(page.locator('#library-tbody tr')).toHaveCount(1);
  await expect(page.locator('#library-tbody tr', { hasText: 'sample-b.pdf' })).toBeVisible();
  await expect(page.locator('#library-tbody tr', { hasText: 'sample-a.pdf' })).toHaveCount(0);
});
