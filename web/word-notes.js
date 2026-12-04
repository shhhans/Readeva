import { fetchPageWordNotes, requestDeleteWordNote } from './api.js';
import { LANGUAGE_LABELS, escapeSelector, renderMultilineText, truncatePreview } from './dom-utils.js';
import { BLOCKS_CHANGED_EVENT } from './parse-panel.js';

/**
 * 保存产物就绪事件（Issue #56）：查询浮层显式保存成功后在面板根上派发（跨面板
 * 零耦合），本组件据此就地挂载新块（duplicated 时定位已有块、保持原插入位置）。
 */
export const WORD_NOTE_SAVED_EVENT = 'word-note-saved';

/** 定位高亮的展示时长（毫秒）：短暂强调后自动消失，不打断阅读。 */
const LOCATE_FLASH_MS = 2000;

/**
 * 保存产物（Issue #56 单词释义；Issue #57 选文译文）：显式保存的查询结果块，显示在
 * 来源文字单元（或旧版内容块）下方，绑定文档与 parseId。
 *
 * - 重开/重连恢复：监听 BLOCKS_CHANGED_EVENT（与翻译层同模式），按当前页 parseId
 *   取回产物并挂载到各自锚点之后（锚点后的既有产物块保持在插入顺序上）；跨单元/
 *   跨区域译文锚点为正文顺序最后被选单元，不落内容列表末尾；
 * - 解析替换（Issue #9 语义）：parseId 变化即作废旧绑定产物视图（清空卡片重新
 *   取回，新解析以空态呈现）；同内容重解析身份不变，产物保留；
 * - 显式保存联动：保存事件携带服务端落盘产物（note）与 duplicated 标记——新产物
 *   就地挂载；重复保存定位已有块（滚动定位 + 短暂强调），保持原插入位置；
 * - 逐块删除：卡片「删除」按钮 → DELETE 接口 → 就地移除，重开不再恢复；失败就地
 *   提示（卡片保留、按钮恢复可重试）。删除不影响原文、其他产物与会话查询缓存；
 * - 来源关联高亮（Issue #57）：悬停产物块时仅对其来源范围（sourceRanges，各单元
 *   字符区间内的词 span）呈现暖砂临时关联高亮；移出即结束，且不清除当前有效选区
 *   （.q-selected 与原生选区保持不变）。
 *
 * 组件零耦合：仅监听面板 DOM 事件与 #parse-blocks 的点击，不改解析面板内部逻辑。
 */
export class WordNotes {
  constructor({ panel, content, blocks }) {
    this.panel = panel;
    this.content = content;
    this.blocksEl = blocks;
    this.docId = null;
    this.page = null;
    this.parseId = null;
    /** 最近一次绑定的解析身份：同页重新解析（身份变化）时据此作废旧产物视图。 */
    this.lastBoundParseId = null;
    /** 页面/文档切换代数：翻页后旧请求的响应作废。 */
    this.generation = 0;
    /** 产物取回的版本号：仅采纳最后一次取回的响应。 */
    this.fetchToken = 0;
    this.onBlocksChanged = this.onBlocksChanged.bind(this);
    this.onBlocksClick = this.onBlocksClick.bind(this);
    this.onNoteSaved = this.onNoteSaved.bind(this);
  }

  attach() {
    this.blocksEl.addEventListener('click', this.onBlocksClick);
    this.panel.addEventListener(BLOCKS_CHANGED_EVENT, this.onBlocksChanged);
    this.panel.addEventListener(WORD_NOTE_SAVED_EVENT, this.onNoteSaved);
  }

  reset() {
    this.generation += 1;
    this.fetchToken += 1;
    this.docId = null;
    this.page = null;
    this.parseId = null;
    this.lastBoundParseId = null;
  }

  /* ---------------- 事件 ---------------- */

  onBlocksChanged(event) {
    const detail = event?.detail ?? {};
    const docId = typeof detail.docId === 'string' ? detail.docId : null;
    const page = Number.isInteger(detail.page) ? detail.page : null;
    if (docId !== this.docId || page !== this.page) {
      // 翻页/切换文档：作废在途请求的渲染，重新取回新页产物。
      this.generation += 1;
      this.fetchToken += 1;
      this.docId = docId;
      this.page = page;
      this.parseId = null;
      this.lastBoundParseId = null;
    }
    if (!detail.parseId) {
      // 内容清空（未解析/加载中）：等待下一次渲染事件。
      this.parseId = null;
      return;
    }
    // 同页解析身份变化（Issue #9 重新解析替换）：旧解析的产物绑定随替换失效——
    // 作废在途请求、清空旧卡片（新解析以空态呈现）；同内容重解析身份不变、产物保留。
    const replaced = this.lastBoundParseId !== null && detail.parseId !== this.lastBoundParseId;
    this.parseId = detail.parseId;
    this.lastBoundParseId = detail.parseId;
    if (replaced) {
      this.generation += 1;
      this.fetchToken += 1;
      // 批量移除（PR65 Fix1 B1）：先清理每张卡片的来源临时关联高亮再移除，
      // 避免节点移除不派发 mouseleave 导致高亮残留在原文词上。
      this.blocksEl.querySelectorAll('.word-note').forEach((el) => {
        this.clearSourceHighlight(el);
        el.remove();
      });
    }
    this.syncSavedNotes();
  }

  onNoteSaved(event) {
    const note = event?.detail?.note;
    if (!note?.id) return;
    if (event.detail.duplicated === true) {
      // 重复保存：定位已有块（保持原插入位置），不重复挂载。
      this.locateNote(note.id);
      return;
    }
    this.renderNote(note);
  }

  onBlocksClick(event) {
    const button = event.target?.closest?.('.word-note-delete');
    if (!button) return;
    // 删除按钮点击不触发联动定位（page-linkage 在 #parse-content 上监听 click）。
    event.stopPropagation();
    event.preventDefault();
    const card = button.closest('.word-note');
    this.deleteNote(card, button).catch(() => {});
  }

  /* ---------------- 取回与恢复 ---------------- */

  async syncSavedNotes() {
    const generation = this.generation;
    const token = ++this.fetchToken;
    const { docId, page } = this;
    let payload;
    try {
      payload = await fetchPageWordNotes(docId, page);
    } catch {
      return; // 服务不可达/重启中：等待下一次事件。
    }
    // 过期响应丢弃：页面已切换（代数变化）或同页重新解析（parseId 变化）或已有更新的取回。
    if (generation !== this.generation || token !== this.fetchToken) return;
    if (!payload?.parseId || payload.parseId !== this.parseId) return;
    for (const note of payload.notes ?? []) {
      this.renderNote(note);
    }
  }

  /* ---------------- 渲染与定位 ---------------- */

  /** 来源锚点元素：文字单元（区域树）或旧版内容块（插入锚点恒为块/单元级）。 */
  getAnchorEl(anchorUnitId) {
    if (!anchorUnitId) return null;
    if (!/^[\w.-]{1,64}$/.test(String(anchorUnitId))) return null;
    const sel = escapeSelector(anchorUnitId);
    return this.blocksEl.querySelector(
      `.parse-text-unit[data-text-unit-id="${sel}"], .parse-block[data-block-id="${sel}"]`,
    );
  }

  /**
   * 来源范围单元元素（PR65 Fix1 容器级粒度）：`块 id.容器序号`（旧版/未映射多容器块
   * 的具体 li/td）解析为该块内第 N 个文本容器；无点号的 id 解析为文字单元或内容块
   * 元素（旧产物块级范围由调用方回退块内首个容器）。解析不到（块缺失/序号越界）
   * 返回 null，该段范围跳过。
   */
  getRangeEl(unitId) {
    if (!unitId || !/^[\w.-]{1,64}$/.test(String(unitId))) return null;
    const id = String(unitId);
    const dot = id.indexOf('.');
    if (dot > 0 && dot < id.length - 1) {
      const index = Number(id.slice(dot + 1));
      if (!Number.isInteger(index) || index < 0) return null;
      const block = this.blocksEl.querySelector(
        `.parse-block[data-block-id="${escapeSelector(id.slice(0, dot))}"]`,
      );
      if (!block) return null;
      return block.querySelectorAll('[data-q-text]')[index] ?? null;
    }
    return this.getAnchorEl(id);
  }

  getNoteEl(id) {
    return this.blocksEl.querySelector(`.word-note[data-note-id="${escapeSelector(id)}"]`);
  }

  /** 在锚点后插入产物块：锚点后的既有产物块保持插入顺序（新块排在其后）。 */
  insertAfterAnchor(anchor, el) {
    let target = anchor;
    let sibling = anchor.nextElementSibling;
    while (sibling?.classList.contains('word-note')) {
      target = sibling;
      sibling = sibling.nextElementSibling;
    }
    target.after(el);
  }

  renderNote(note) {
    if (!note?.id || !this.parseId || note.parseId !== this.parseId) return;
    if (this.getNoteEl(note.id)) return; // 已挂载（同一身份只有一块）
    const el = this.createNoteEl(note);
    const anchor = this.getAnchorEl(note.anchorUnitId);
    if (anchor) this.insertAfterAnchor(anchor, el);
    else this.blocksEl.append(el); // 锚点缺失（异常数据）：列表末尾兜底，不丢内容
  }

  /** 定位已有块：滚动到可视区中心 + 短暂强调（保持原插入位置，不移动块）。 */
  locateNote(id) {
    const card = this.getNoteEl(id);
    if (!card?.isConnected) return;
    const contentRect = this.content.getBoundingClientRect();
    const rect = card.getBoundingClientRect();
    this.content.scrollTop += rect.top - contentRect.top - (contentRect.height - rect.height) / 2;
    card.classList.add('is-located');
    clearTimeout(card.locateTimer);
    card.locateTimer = setTimeout(() => {
      card.classList.remove('is-located');
      delete card.locateTimer;
    }, LOCATE_FLASH_MS);
  }

  /* ---------------- 删除 ---------------- */

  /**
   * 删除一条产物（用户主动触发，直接删除无确认）：成功后就地移除卡片，重开不再
   * 恢复；失败就地提示（不刷新整页，卡片保留、按钮恢复可重试）。
   */
  async deleteNote(card, button) {
    if (!card?.isConnected || card.dataset.deleting === 'true') return;
    if (!this.docId || this.page == null || !this.parseId) return;
    const generation = this.generation;
    card.dataset.deleting = 'true';
    if (button) button.disabled = true;
    try {
      await requestDeleteWordNote(this.docId, this.page, card.dataset.noteId ?? '', this.parseId);
      if (generation !== this.generation) return;
      // 成功移除前清理来源临时关联高亮（PR65 Fix1 B1）：节点移除不派发 mouseleave，
      // 显式清理避免高亮残留在原文词上；失败路径不清（卡片保留，悬停关联仍在）。
      this.clearSourceHighlight(card);
      card.remove();
    } catch (err) {
      if (generation !== this.generation) return;
      card.dataset.deleting = 'false';
      if (button) button.disabled = false;
      let errorEl = card.querySelector('.word-note-error');
      if (!errorEl) {
        errorEl = document.createElement('p');
        errorEl.className = 'word-note-error';
        card.querySelector('.word-note-body')?.append(errorEl);
      }
      errorEl.textContent = `删除失败：${err?.message ?? '未知错误'}`;
      errorEl.hidden = false;
    }
  }

  /* ---------------- 卡片结构 ---------------- */

  createNoteEl(note) {
    const el = document.createElement('div');
    el.className = 'word-note';
    el.dataset.noteId = note.id;
    el.dataset.noteKind = note.kind ?? '';
    const header = document.createElement('div');
    header.className = 'word-note-header';
    const label = document.createElement('span');
    label.className = 'word-note-label';
    label.textContent = note.kind === 'translation' ? '译文' : '释义';
    // 原文内容：选文译文可能较长，截断展示（完整文本 title 悬浮）。
    const word = document.createElement('span');
    word.className = 'word-note-word';
    word.textContent = truncatePreview(note.sourceText ?? '');
    if ((note.sourceText ?? '').length > 60) word.title = note.sourceText;
    header.append(label, word);
    const sourceTag = document.createElement('span');
    sourceTag.className = 'word-note-source-tag';
    sourceTag.textContent = note.kind === 'dictionary' ? '词典' : note.kind === 'translation' ? '选文' : 'AI';
    header.append(sourceTag);
    if (note.kind !== 'dictionary' && note.model) {
      const engine = document.createElement('span');
      engine.className = 'word-note-engine mono';
      const target =
        note.kind === 'translation' && note.targetLanguage
          ? ` → ${LANGUAGE_LABELS[note.targetLanguage] ?? note.targetLanguage}`
          : '';
      engine.textContent = `${note.model}${target}`;
      header.append(engine);
    }
    const spacer = document.createElement('span');
    spacer.className = 'spacer';
    header.append(spacer);
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'word-note-delete';
    del.textContent = '删除';
    del.title = note.kind === 'translation' ? '删除这条保存译文' : '删除这条保存释义';
    header.append(del);
    el.append(header);

    const body = document.createElement('div');
    body.className = 'word-note-body';
    const textEl = document.createElement('p');
    textEl.className = 'word-note-text';
    renderMultilineText(textEl, note.resultText ?? '');
    body.append(textEl);
    const errorEl = document.createElement('p');
    errorEl.className = 'word-note-error';
    errorEl.hidden = true;
    body.append(errorEl);
    el.append(body);

    // 来源关联高亮（Issue #57）：悬停块 → 来源范围词暖砂高亮；移出 → 结束临时关联
    //（不清除当前有效选区与原生选区）。
    const highlightOn = () => this.setSourceHighlight(el, note, true);
    const highlightOff = () => this.setSourceHighlight(el, note, false);
    el.addEventListener('mouseenter', highlightOn);
    el.addEventListener('mouseleave', highlightOff);
    return el;
  }

  /**
   * 来源范围临时关联高亮：按产物 sourceRanges 找到各范围单元内的词 span，与区间
   * 相交者加 .q-linked-source（暖砂底色）。范围单元经 getRangeEl 解析（PR65 Fix1
   * 容器级粒度：多容器块的「块 id.序号」直接命中容器；旧产物块级范围回退块内首个
   * 容器；文字单元内取其唯一容器）。仅记录本块高亮的词，移出时精确还原，不影响
   * 其他产物的高亮、拖选预览或选中态。
   */
  setSourceHighlight(card, note, active) {
    if (active) {
      const words = [];
      for (const range of note.sourceRanges ?? []) {
        const unit = this.getRangeEl(range.unitId);
        if (!unit) continue;
        const container = unit.hasAttribute('data-q-text')
          ? unit
          : (unit.querySelector('[data-q-text]') ?? unit);
        for (const word of container.querySelectorAll('.q-word')) {
          const start = Number(word.dataset.qStart ?? 0);
          const end = start + (word.textContent?.length ?? 0);
          if (start < range.textEnd && end > range.textStart) {
            word.classList.add('q-linked-source');
            words.push(word);
          }
        }
      }
      card.linkedWords = words;
    } else {
      this.clearSourceHighlight(card);
    }
  }

  /**
   * 清理本卡片的来源临时关联高亮（精确还原）：只移除本卡片记录的词上的
   * .q-linked-source，不动 .q-selected、原生选区或其他卡片的高亮（PR65 Fix1 B1：
   * 删除成功/批量移除路径复用，节点移除不派发 mouseleave，必须显式清理）。
   */
  clearSourceHighlight(card) {
    for (const word of card?.linkedWords ?? []) word.classList.remove('q-linked-source');
    delete card?.linkedWords;
  }
}
