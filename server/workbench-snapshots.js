import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { WorkbenchError } from './workbench.js';
import { extractPage } from './docling.js';

/**
 * 实验快照存储（Issue #31，父规格 #29 用户故事 29–40）。
 *
 * 持久写入项目 tmp（READEVA_WORKBENCH_DIR，默认 <项目>/tmp/workbench），与阅读器
 * 成果（data/）结构性隔离；正式阅读器不消费实验结果：
 *
 *   <root>/experiments/<experimentId>.json   快照（不可变；标签/页码/生效配置/结果/耗时）
 *   <root>/experiments/pages/<experimentId>.pdf   当页单页 PDF 副本（仅当页，恢复原页展示）
 *
 * 不可变契约（#29 故事 39）：保存总是创建**新**快照；没有更新/删除端点。同一次
 * 运行重复保存返回既有快照（reused:true，双击不产生重复标签）。快照包含内容块
 * 与可用底层文字单元（#31 验收 7），恢复 bbox 检查无需重新解析。
 *
 * 原页副本「只保留当页」：从实验文档副本（内容寻址 uploads/<sha256>.pdf）重新
 * 抽取当页（extractPage 元数据固定 → 字节确定），不复制整本源 PDF。
 */
export class WorkbenchSnapshotStore {
  constructor({ root, store, extractPageImpl = extractPage } = {}) {
    this.root = path.resolve(root);
    this.experimentsDir = path.join(this.root, 'experiments');
    this.pagesDir = path.join(this.experimentsDir, 'pages');
    fsSync.mkdirSync(this.pagesDir, { recursive: true });
    this.store = store;
    this.extractPage = extractPageImpl;
    /** runId → { experiment, reused }（同一次运行重复保存幂等）。 */
    this.savedByRun = new Map();
  }

  /** 标签默认名称：页码与时间（#31 验收 8）；可被自定义覆盖（trim 后非空）。 */
  defaultLabel(page) {
    const time = new Date().toLocaleTimeString('zh-CN', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    return `第${page}页 ${time}`;
  }

  normalizeLabel(rawLabel, page) {
    const custom = typeof rawLabel === 'string' ? rawLabel.trim().slice(0, 80) : '';
    return custom || this.defaultLabel(page);
  }

  /**
   * 保存一次成功运行为不可变快照。
   * run 记录来自 WorkbenchRunManager（succeeded）；文档副本缺失（tmp 被清理）
   * 时明确失败——当页副本是恢复原页展示的必要条件，缺它不算保存成功。
   */
  async saveFromRun(run, { label } = {}) {
    const reused = this.savedByRun.get(run.runId);
    if (reused) {
      const existing = await this.get(reused.experimentId).catch(() => null);
      if (existing) return { experiment: existing, reused: true };
      // 既有快照文件丢失（tmp 被外部清理）：允许重新保存一份新快照。
    }
    const bytes = await this.store.readDocument(run.documentId).catch(() => null);
    if (!bytes) {
      throw new WorkbenchError('实验源 PDF 副本缺失，无法保存当页单页副本（请重新选择本地 PDF 后再运行并保存）', { status: 409, code: 'source-missing' });
    }
    let pageBytes;
    try {
      ({ bytes: pageBytes } = await this.extractPage(bytes, run.page));
    } catch (err) {
      throw new WorkbenchError(`当页单页副本抽取失败：${err.message}`, { status: 409, code: 'page-extract-failed' });
    }

    const experimentId = `exp-${crypto.randomBytes(6).toString('hex')}`;
    const snapshot = {
      experimentId,
      label: this.normalizeLabel(label, run.page),
      createdAt: new Date().toISOString(),
      page: run.page,
      document: {
        id: run.documentId,
        name: run.documentName,
        pageCount: run.documentPageCount,
        // workbench 文档 id 即内容寻址 sha256（WorkbenchStore 以 sha256 为 id）。
        sha256: run.documentId,
      },
      // 生效配置：创建 run 时校验并补齐默认值后的完整配置快照（与结果同源）。
      config: run.config,
      durationMs: run.durationMs,
      submittedAt: run.submittedAt,
      finishedAt: run.finishedAt,
      // PDF 内容身份：当页单页副本 sha256（与运行记录 pageContentSha256 同源）。
      pageContentSha256: run.pageContentSha256,
      result: {
        parseId: run.parseId,
        errors: run.errors ?? [],
        blocks: run.blocks,
        textUnits: run.textUnits,
      },
    };

    const copyPath = path.join(this.pagesDir, `${experimentId}.pdf`);
    const jsonPath = path.join(this.experimentsDir, `${experimentId}.json`);
    // 先写当页副本再写快照 JSON；JSON 是列表与恢复的唯一入口，写失败则回收副本（零残留）。
    const pageSha = crypto.createHash('sha256').update(pageBytes).digest('hex');
    await fs.writeFile(copyPath, pageBytes);
    try {
      const payload = JSON.stringify({ ...snapshot, pageContentSha256: pageSha }, null, 2);
      await fs.writeFile(jsonPath, payload);
    } catch (err) {
      await fs.rm(copyPath, { force: true }).catch(() => {});
      throw new WorkbenchError(`实验快照写入失败：${err.message}`, { status: 500 });
    }
    const saved = { ...snapshot, pageContentSha256: pageSha };
    this.savedByRun.set(run.runId, { experimentId });
    return { experiment: saved, reused: false };
  }

  /** 轻量列表（不含结果块；含生效配置，供参数差异比较）。按创建时间倒序。 */
  async list() {
    let names;
    try {
      names = await fs.readdir(this.experimentsDir);
    } catch {
      return [];
    }
    const entries = [];
    for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
      try {
        const raw = JSON.parse(await fs.readFile(path.join(this.experimentsDir, name), 'utf8'));
        entries.push({
          experimentId: raw.experimentId,
          label: raw.label,
          createdAt: raw.createdAt,
          page: raw.page,
          documentId: raw.document?.id ?? null,
          documentName: raw.document?.name ?? null,
          pageCount: raw.document?.pageCount ?? null,
          durationMs: raw.durationMs,
          parseId: raw.result?.parseId ?? null,
          config: raw.config ?? null,
        });
      } catch {
        // 损坏/未写完的快照文件不进列表（服务端容忍，不阻断其余快照）。
      }
    }
    return entries.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  }

  async get(experimentId) {
    if (typeof experimentId !== 'string' || !/^exp-[0-9a-f]{12}$/.test(experimentId)) {
      throw new WorkbenchError('experiment not found', { status: 404 });
    }
    let raw;
    try {
      raw = JSON.parse(await fs.readFile(path.join(this.experimentsDir, `${experimentId}.json`), 'utf8'));
    } catch {
      throw new WorkbenchError('experiment not found', { status: 404 });
    }
    return raw;
  }

  /** 当页单页 PDF 副本字节流（恢复原页展示的数据源；快照不可变 → 字节不可变）。 */
  async readPageCopy(experimentId) {
    await this.get(experimentId); // 存在性校验（404 语义一致）
    const copyPath = path.join(this.pagesDir, `${experimentId}.pdf`);
    try {
      return await fs.readFile(copyPath);
    } catch {
      throw new WorkbenchError('当页单页副本缺失（快照不完整）', { status: 410, code: 'page-copy-missing' });
    }
  }
}
