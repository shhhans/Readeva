/**
 * MiniMax 翻译服务适配层（Issue #8）。
 *
 * 通过 MiniMax **中国站（国内站）** 的 OpenAI 兼容 Chat Completions 接口翻译选文/内容块：
 *   POST {baseUrl}/chat/completions
 *   Authorization: Bearer <MINIMAX_API_KEY>
 *
 * - 默认 base URL 取国内站官方文档（platform.minimaxi.com「模型调用」URL 配置）：
 *   OpenAI 兼容 https://api.minimax.cn/v1（国际站为 api.minimax.io，不使用——
 *   密钥与模型订阅按站区分，用错站点会鉴权失败；可用 READEVA_MINIMAX_BASE_URL
 *   覆盖以便测试指向 mock，默认值始终是中国站）。
 * - 模型固定 MiniMax-M3.1-Flash（国内站文档模型名）。
 * - 密钥只从服务端环境变量 MINIMAX_API_KEY 读取；客户端不接触密钥与上游地址，
 *   API 响应、日志与错误信息都不携带密钥（错误信息只含状态码与截断的响应体）。
 */

export const MINIMAX_MODEL = 'MiniMax-M3.1-Flash';
export const DEFAULT_MINIMAX_BASE_URL = 'https://api.minimax.cn/v1';
/** 指定密钥环境变量（Hans 确认本机已设置；客户端不接触）。 */
export const MINIMAX_API_KEY_ENV = 'MINIMAX_API_KEY';

export class MinimaxServiceError extends Error {
  constructor(message, { status } = {}) {
    super(message);
    this.name = 'MinimaxServiceError';
    this.status = status;
  }
}

/** 目标语言代码 → 提示词中的语言名（未列举的代码原样使用）。 */
const LANGUAGE_NAMES = {
  zh: 'Simplified Chinese (简体中文)',
  en: 'English (英文)',
};

export function targetLanguagePromptName(code) {
  return LANGUAGE_NAMES[code] ?? code;
}

function systemPrompt(targetName) {
  return [
    'You are a professional translator for PDF document content.',
    `Translate the user message into ${targetName}.`,
    'Preserve the original structure: translate line by line, keep table cell text short, and keep numbers, symbols, URLs and proper nouns accurate.',
    'Reply with the translation only — no explanations and no surrounding quotes.',
  ].join(' ');
}

/**
 * 整词解释提示词（Issue #55）：词典未收录/故障时回退 LLM，结合所在句子
 * 解释该词在上下文中的含义（中文目标语言沿用当前产品行为）。
 */
function wordExplanationPrompt(targetName) {
  return [
    'You are a reading assistant helping a reader understand a word from a PDF document.',
    'Explain what the given word means as used in the provided sentence context.',
    `Reply in ${targetName} with a concise explanation of the word's meaning in this context; mention the part of speech if helpful.`,
    'If no sentence context is provided, explain the word generally.',
    'Reply with the explanation only — no meta commentary and no surrounding quotes.',
  ].join(' ');
}

/**
 * 词汇发现提示词（Issue #85 第一阶段，两阶段交互之「LLM 发现表达」）：
 * 从句子语境中识别与种子表达相关的词典价值表达（单词/短语动词/固定搭配/习语），
 * 归一到词典基本形（考虑变形与分隔短语动词）。LLM 只负责发现；候选义项由程序
 * 查询来源词典提供，LLM 不得自造释义。
 */
const DISCOVERY_SYSTEM_PROMPT = [
  'You are a vocabulary discovery assistant for English reading.',
  'Identify dictionary-worthy English expressions (single words, phrasal verbs, collocations, idioms) that appear in the given context and relate to the seed text.',
  'Consider inflected forms (tense, plural, gerund) and separated phrasal verbs (e.g. "look the word up" relates to "look up"); always return the base dictionary form.',
  'Reply with STRICT JSON only — no explanations, no code fences — in exactly this shape:',
  '{"expressions":[{"expression":"base form","form":"form as it appears in the context"}]}',
  'Return at most 3 items and no duplicates. If nothing relevant can be identified, reply {"expressions":[]}.',
].join(' ');

/**
 * 义项选择提示词（Issue #85 第一阶段，两阶段交互之「LLM 选择候选义项」）：
 * 只能从程序提供的候选义项中选择，或明确返回无法匹配；不提供候选以外的内容。
 * 程序在响应后严格校验引用是否真实存在。
 */
const SENSE_SELECT_SYSTEM_PROMPT = [
  'You are a dictionary sense selector.',
  'You are given a sentence context and candidate senses (with their ids) from a dictionary for one or more expressions.',
  'For each expression choose the single candidate sense id that best matches how the expression is used in this context.',
  'If none of the candidate senses fits the context, or you are not sure, use null for that expression.',
  'Never invent sense ids — only use the candidate ids provided.',
  'Reply with STRICT JSON only — no explanations, no code fences — in exactly this shape:',
  '{"selections":[{"expression":"the expression","senseId":"candidate sense id or null"}]}',
].join(' ');

/**
 * M 系列模型可能在 message.content 中内嵌 <think>…</think> 思考段（非流式输出）；
 * 翻译只取思考后的正文。没有思考段时原样返回。
 */
function stripThinking(content) {
  return String(content)
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
}

/**
 * 从思考后正文中提取第一个完整 JSON 对象（Issue #85 词汇发现的两阶段结构化
 * 返回）：模型可能偶有前后缀文字，取首个 "{" 到最后一个 "}" 之间片段解析；
 * 解析失败返回 null（调用方按异常结构化返回处理，不伪造词典依据）。
 */
function extractJsonObject(text) {
  const content = String(text ?? '');
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(content.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * 上游错误响应脱敏：只从 JSON 结构化字段提取短错误消息，剥离控制字符与意外回显的密钥；
 * 非 JSON 响应体（如代理 HTML 错误页）不直接回传原文。
 */
function sanitizeUpstreamError(bodyText, apiKey) {
  if (!bodyText) return '';
  let message = '';
  try {
    const parsed = JSON.parse(bodyText);
    const candidate =
      (typeof parsed?.error === 'string' && parsed.error) ||
      (typeof parsed?.error?.message === 'string' && parsed.error.message) ||
      (typeof parsed?.base_resp?.status_msg === 'string' && parsed.base_resp.status_msg) ||
      (typeof parsed?.message === 'string' && parsed.message) ||
      '';
    message = candidate;
  } catch {
    return '';
  }
  if (!message) return '';
  let safe = message.replace(/[\r\n\t]+/g, ' ').trim();
  if (apiKey) safe = safe.split(apiKey).join('[redacted]');
  safe = safe.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  return safe.slice(0, 160);
}

/**
 * MiniMax 翻译客户端：单段文本 → 译文。
 * 翻译请求由用户主动触发（每次请求即一次翻译调用），服务端不做批量/排队。
 */
export class MiniMaxTranslator {
  constructor({
    apiKey,
    baseUrl = DEFAULT_MINIMAX_BASE_URL,
    model = MINIMAX_MODEL,
    timeoutMs = 120_000,
    fetchImpl = fetch,
  } = {}) {
    this.apiKey = apiKey ?? '';
    this.baseUrl = (baseUrl ?? DEFAULT_MINIMAX_BASE_URL).replace(/\/+$/, '');
    this.model = model;
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 120_000;
    this.fetchImpl = fetchImpl;
  }

  /** 翻译服务是否已配置（仅取决于密钥；配置信息可安全暴露给客户端）。 */
  get configured() {
    return Boolean(this.apiKey);
  }

  /**
   * 翻译一段文本。返回 { text, model }；任何失败抛 MinimaxServiceError
   * （失败路径不产生译文，由调用方保证「失败不写入成功译文」）。
   */
  async translate({ text, targetLanguage = 'zh' }) {
    if (!this.apiKey) {
      throw new MinimaxServiceError('minimax api key is not configured');
    }
    if (!text || !String(text).trim()) {
      throw new MinimaxServiceError('nothing to translate');
    }
    return this.#chat({
      systemContent: systemPrompt(targetLanguagePromptName(targetLanguage)),
      userContent: String(text),
    });
  }

  /**
   * 解释一个词在句子上下文中的含义（Issue #55 词典未收录/故障回退）。
   * sentence 可缺省：无上下文时按词的一般含义解释。返回 { text, model }；
   * 失败抛 MinimaxServiceError（与 translate 同样的错误语义）。
   */
  async explainWord({ word, sentence = '', targetLanguage = 'zh' }) {
    if (!this.apiKey) {
      throw new MinimaxServiceError('minimax api key is not configured');
    }
    const trimmedWord = String(word ?? '').trim();
    if (!trimmedWord) {
      throw new MinimaxServiceError('no word to explain');
    }
    const context = String(sentence ?? '').trim();
    const userContent = context ? `Word: ${trimmedWord}\nSentence: ${context}` : `Word: ${trimmedWord}`;
    return this.#chat({
      systemContent: wordExplanationPrompt(targetLanguagePromptName(targetLanguage)),
      userContent,
    });
  }

  /**
   * 阶段一（Issue #85）：从句子语境发现与种子表达相关的词典价值表达。
   * 返回 { expressions: [{ expression, form }], model }（≤3 项）；异常结构化
   * 返回（非 JSON/缺 expressions 数组）抛 MinimaxServiceError。
   */
  async discoverExpressions({ seed, context }) {
    if (!this.apiKey) {
      throw new MinimaxServiceError('minimax api key is not configured');
    }
    const trimmedSeed = String(seed ?? '').trim();
    const trimmedContext = String(context ?? '').trim();
    if (!trimmedSeed || !trimmedContext) {
      throw new MinimaxServiceError('seed and context are required for discovery');
    }
    const { text, model } = await this.#chat({
      systemContent: DISCOVERY_SYSTEM_PROMPT,
      userContent: `Seed: ${trimmedSeed}\nContext: ${trimmedContext}`,
    });
    const parsed = extractJsonObject(text);
    if (!parsed || !Array.isArray(parsed.expressions)) {
      throw new MinimaxServiceError('vocabulary discovery response is not valid JSON');
    }
    const expressions = [];
    for (const item of parsed.expressions) {
      const expression = typeof item?.expression === 'string' ? item.expression.trim() : '';
      if (!expression) continue;
      const form = typeof item?.form === 'string' && item.form.trim() ? item.form.trim() : null;
      expressions.push({
        expression: expression.slice(0, 80),
        form: form ? form.slice(0, 80) : null,
      });
    }
    return { expressions: expressions.slice(0, 3), model };
  }

  /**
   * 阶段二（Issue #85）：从程序提供的候选义项中按语境选择（或明确无法匹配）。
   * candidates: [{ expression, senses: [{ senseId, definition }] }]；
   * 返回 { selections: [{ expression, senseId }], model }——senseId 为 null 表示
   * 无法匹配；异常结构化返回抛 MinimaxServiceError。引用是否真实存在由调用方
   * 严格校验（引用存在不等于语义选择正确）。
   */
  async selectSenses({ context, candidates }) {
    if (!this.apiKey) {
      throw new MinimaxServiceError('minimax api key is not configured');
    }
    const trimmedContext = String(context ?? '').trim();
    if (!trimmedContext || !Array.isArray(candidates) || candidates.length === 0) {
      throw new MinimaxServiceError('context and candidates are required for sense selection');
    }
    const lines = [];
    for (const candidate of candidates) {
      lines.push(`Expression: ${candidate.expression}`);
      for (const sense of candidate.senses ?? []) {
        lines.push(`- ${sense.senseId}: ${sense.definition ?? ''}`);
      }
      lines.push('');
    }
    const { text, model } = await this.#chat({
      systemContent: SENSE_SELECT_SYSTEM_PROMPT,
      userContent: `Context: ${trimmedContext}\n\n${lines.join('\n')}`,
    });
    const parsed = extractJsonObject(text);
    const rawSelections = Array.isArray(parsed?.selections) ? parsed.selections : null;
    if (!rawSelections) {
      throw new MinimaxServiceError('vocabulary sense selection response is not valid JSON');
    }
    const selections = [];
    for (const item of rawSelections) {
      if (typeof item?.expression !== 'string' || !item.expression.trim()) continue;
      const senseId = typeof item.senseId === 'string' && item.senseId.trim() ? item.senseId.trim() : null;
      selections.push({ expression: item.expression.trim(), senseId });
    }
    return { selections, model };
  }

  /**
   * Chat Completions 共用出站请求：单段用户消息 → 思考后正文。
   * 密钥只出现在服务端出站请求头；绝不进入日志/错误信息/响应。
   */
  async #chat({ systemContent, userContent }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: 'system', content: systemContent },
            { role: 'user', content: userContent },
          ],
          stream: false,
        }),
        signal: controller.signal,
      });
    } catch (err) {
      throw new MinimaxServiceError(
        err?.name === 'AbortError'
          ? `minimax request timed out after ${this.timeoutMs}ms`
          : `minimax service unreachable: ${err.message}`,
      );
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      const detail = sanitizeUpstreamError(bodyText, this.apiKey);
      throw new MinimaxServiceError(
        `minimax request failed: HTTP ${response.status}${detail ? ` ${detail}` : ''}`,
        { status: response.status },
      );
    }
    let payload;
    try {
      payload = await response.json();
    } catch (err) {
      throw new MinimaxServiceError(`minimax response is not valid JSON: ${err.message}`);
    }
    const baseResp = payload?.base_resp;
    if (baseResp && Number(baseResp.status_code) !== 0) {
      throw new MinimaxServiceError(
        `minimax request failed: ${baseResp.status_code} ${baseResp.status_msg ?? ''}`.trim(),
      );
    }
    const content = payload?.choices?.[0]?.message?.content;
    const text = stripThinking(content);
    if (!text) {
      throw new MinimaxServiceError('minimax response missing content');
    }
    return { text, model: this.model };
  }
}
