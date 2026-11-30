import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 固定结果的 Docling 服务 mock：实现 docling-serve 兼容线协议
 *   POST /v1/convert/file/async   → { task_id, task_status }
 *   GET  /v1/status/poll/{task}   → { task_status: started → success|failure }
 *   GET  /v1/result/{task}        → { document: { json_content }, status, errors }
 *
 * 日常自动化指向本 mock（READEVA_DOCLING_URL），不依赖真实外部服务。
 * 返回句柄可运行时切换行为（模拟失败/重试）并检查调用记录。
 */

function loadDocument(doc) {
  if (typeof doc === 'string') return JSON.parse(fs.readFileSync(doc, 'utf8'));
  return doc;
}

/**
 * 从 multipart/form-data 请求体中提取全部文本字段与第一个文件部分。
 * 文本字段（同名重复 → 数组）供实验台断言「实际生效参数确实传递给解析服务」。
 */
function extractMultipartFields(body, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType ?? '');
  if (!match) return {};
  const boundary = Buffer.from(`--${match[1] ?? match[2]}`);
  const fields = {};
  let cursor = body.indexOf(boundary);
  while (cursor >= 0) {
    const lineEnd = body.indexOf('\r\n', cursor);
    if (lineEnd < 0) break;
    const headerEnd = body.indexOf('\r\n\r\n', lineEnd);
    if (headerEnd < 0) break;
    const headers = body.toString('utf8', cursor, headerEnd);
    if (/filename="/i.test(headers)) {
      // 文件部分由 extractMultipartFile 处理；这里只收集文本字段。
      cursor = body.indexOf(boundary, headerEnd);
      continue;
    }
    const nameMatch = /name="([^"]*)"/i.exec(headers);
    const valueEnd = body.indexOf(boundary, headerEnd + 4);
    if (!nameMatch || valueEnd < 0) break;
    let value = body.toString('utf8', headerEnd + 4, valueEnd);
    if (value.endsWith('\r\n')) value = value.slice(0, -2);
    const name = nameMatch[1];
    if (name in fields) {
      if (Array.isArray(fields[name])) fields[name].push(value);
      else fields[name] = [fields[name], value];
    } else {
      fields[name] = value;
    }
    cursor = valueEnd;
  }
  return fields;
}

/** 从 multipart/form-data 请求体中提取第一个文件部分。 */
function extractMultipartFile(body, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType ?? '');
  if (!match) throw new Error('mock docling: request is not multipart');
  const boundary = Buffer.from(`--${match[1] ?? match[2]}`);
  const marker = body.indexOf(boundary);
  if (marker < 0) throw new Error('mock docling: boundary not found in body');
  const markerLineEnd = body.indexOf('\r\n', marker);
  if (markerLineEnd < 0) throw new Error('mock docling: malformed part header');
  const headerEnd = body.indexOf('\r\n\r\n', markerLineEnd);
  if (headerEnd < 0) throw new Error('mock docling: malformed part header');
  const headers = body.toString('latin1', markerLineEnd + 2, headerEnd);
  const filenameMatch = /filename="([^"]*)"/i.exec(headers);
  if (!filenameMatch) throw new Error('mock docling: no file part found');
  const payloadStart = headerEnd + 4;
  const closing = body.indexOf(boundary, payloadStart);
  if (closing < 0) throw new Error('mock docling: closing boundary not found');
  // 边界前有一个 CRLF 属于分隔符，不属于文件内容。
  let end = closing;
  if (body[end - 1] === 0x0a && body[end - 2] === 0x0d) end -= 2;
  return { filename: filenameMatch[1], bytes: body.subarray(payloadStart, end) };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function startMockDocling({
  defaultDocument = 'tests/fixtures/docling/default-page.json',
  byPage = {},
  pollsBeforeDone = 1,
  convertDelayMs = 0,
  /** 按页固定失败：{ [页码]: 失败原因 }；运行时可用 setFailPages 切换。 */
  failPages = {},
  /** 配置目录（Issue #31）：固定 Docling 版本目录（/config-catalog 端点）。 */
  catalogPath = 'tests/fixtures/docling/workbench-catalog.json',
} = {}) {
  const requests = [];
  let resultCalls = 0;
  const tasks = new Map(); // taskId -> { polls, outcome }
  let taskCounter = 0;
  let steps = null; // 行为脚本：逐次消耗；null = 始终成功
  let stepIndex = 0;
  let pageFailures = { ...failPages };
  let pollDelay = convertDelayMs; // 运行时可变（setConvertDelay），供动态 pacing 测试

  const nextOutcome = () => {
    if (!steps) return { mode: 'success', document: null };
    const step = steps[Math.min(stepIndex, steps.length - 1)];
    stepIndex += 1;
    return step;
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://mock-docling');

    if (req.method === 'GET' && url.pathname === '/health') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, service: 'mock-docling', version: '2.153.0' }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/config-catalog') {
      res.setHeader('content-type', 'application/json');
      if (!catalogPath) {
        // catalogPath=null 模拟旧版服务无目录端点（实验台降级路径）。
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      res.end(fs.readFileSync(path.resolve(catalogPath), 'utf8'));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/convert/file/async') {
      const upload = extractMultipartFile(body, req.headers['content-type']);
      const textFields = extractMultipartFields(body, req.headers['content-type']);
      const record = {
        kind: 'convert',
        filename: upload.filename,
        byteLength: upload.bytes.length,
        sha256: crypto.createHash('sha256').update(upload.bytes).digest('hex'),
        at: new Date().toISOString(),
        fields: textFields,
      };
      requests.push(record);

      const pageMatch = /page-(\d+)\.pdf$/.exec(upload.filename ?? '');
      const page = pageMatch ? Number(pageMatch[1]) : null;
      const failMessage = pageFailures[String(page)];
      const outcome = failMessage
        ? { mode: 'failure', message: failMessage }
        : nextOutcome();
      const task = {
        id: `mock-task-${++taskCounter}`,
        polls: 0,
        page,
        outcome,
        document: outcome.document ? loadDocument(outcome.document) : null,
      };
      tasks.set(task.id, task);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ task_id: task.id, task_status: 'started', task_position: 0, task_meta: null }));
      return;
    }

    const pollMatch = /^\/v1\/status\/poll\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && pollMatch) {
      const task = tasks.get(decodeURIComponent(pollMatch[1]));
      if (!task) {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'unknown task' }));
        return;
      }
      task.polls += 1;
      if (pollDelay) await delay(pollDelay);
      let status;
      if (task.polls <= pollsBeforeDone) {
        status = 'started';
      } else {
        status = task.outcome.mode === 'failure' ? 'failure' : 'success';
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ task_id: task.id, task_status: status, task_position: 0, task_meta: null }));
      return;
    }

    const resultMatch = /^\/v1\/result\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && resultMatch) {
      resultCalls += 1;
      const task = tasks.get(decodeURIComponent(resultMatch[1]));
      if (!task) {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'unknown task' }));
        return;
      }
      if (task.polls <= pollsBeforeDone) {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'result not ready' }));
        return;
      }
      res.setHeader('content-type', 'application/json');
      if (task.outcome.mode === 'failure') {
        res.end(
          JSON.stringify({
            document: {},
            status: 'failure',
            errors: [{ kind: 'conversion', message: task.outcome.message ?? 'mock conversion failure' }],
          }),
        );
        return;
      }
      const jsonContent =
        task.document ?? (pageSpecific(task.page) ?? loadDocument(defaultDocument));
      res.end(
        JSON.stringify({
          document: { md_content: '', json_content: jsonContent },
          status: 'success',
          errors: [],
        }),
      );
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not found' }));
  });

  const pageSpecific = (page) => {
    if (page !== null && byPage[String(page)] !== undefined) {
      return loadDocument(byPage[String(page)]);
    }
    return null;
  };

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        requests,
        /** 传入 null 恢复默认成功行为；数组 = 按次消耗的行为脚本。 */
        setBehavior(next) {
          steps = next;
          stepIndex = 0;
        },
        /** 运行时切换按页固定失败（null/{} = 清除）。优先于行为脚本。 */
        setFailPages(next) {
          pageFailures = { ...(next ?? {}) };
        },
        /** 运行时切换轮询延迟（模拟转换快/慢），供动态 pacing 测试。 */
        setConvertDelay(next) {
          pollDelay = Number(next) || 0;
        },
        convertCalls() {
          return requests.filter((r) => r.kind === 'convert').length;
        },
        /** 结果获取次数（服务端取回转换结果的总次数；供删除联动测试用确定信号）。 */
        resultCalls() {
          return resultCalls;
        },
        close() {
          return new Promise((done) => server.close(done));
        },
      });
    });
  });
}
