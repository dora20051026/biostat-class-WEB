/* ============================================================
   BioStat Studio — Handover Studio (Step 04)
   Multi-File & Multi-Analysis Evidence Log + Editable Report Builder
   ============================================================ */

(function () {
  "use strict";

  const STORAGE_KEY = "biostat_handover_studio_v1";
  const $ = (id) => document.getElementById(id);

  const handover = {
    autoCapture: true,
    meta: {
      title: "生物統計分析交接報告",
      project: "",
      from: "",
      to: "",
      date: new Date().toISOString().slice(0, 10),
    },
    records: [],
    docHtml: "",
  };

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function defaultDocTemplate() {
    return `
      <div class="handover-template-placeholder">
        <h2>交接文件編輯區</h2>
        <p>請從左側「分析紀錄庫」勾選需要的檔案與統計／圖表結果，點擊 <strong>「彙整所選項目」</strong> 或 <strong>「一鍵彙整全部紀錄」</strong>，系統會自動產生完整交接內容並移除此提示。</p>
      </div>
    `.trim();
  }

  function stripPlaceholderFromEditor(editor) {
    if (!editor) return false;
    let removed = false;
    editor.querySelectorAll(".handover-template-placeholder").forEach((el) => {
      el.remove();
      removed = true;
    });
    // Also clean legacy default template text if saved in older localStorage
    if (
      editor.innerHTML.includes("請簡述本次交接涵蓋的資料檔案名稱") ||
      editor.innerHTML.includes("主要資料檔：待補充")
    ) {
      editor.innerHTML = "";
      removed = true;
    }
    return removed;
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(handover));
      const statusEl = $("handover-save-status");
      if (statusEl) statusEl.textContent = `已自動儲存 (${new Date().toLocaleTimeString("zh-TW", { hour12: false })})`;
    } catch (err) {
      // If quota exceeded due to large base64 plots, strip oldest plot thumbnails and retry
      try {
        const compact = JSON.parse(JSON.stringify(handover));
        for (let i = 0; i < compact.records.length - 3; i++) {
          if (compact.records[i].imageDataUrl) compact.records[i].imageDataUrl = "";
        }
        localStorage.setItem(STORAGE_KEY, JSON.stringify(compact));
      } catch (_) {
        const statusEl = $("handover-save-status");
        if (statusEl) statusEl.textContent = "本機儲存空間已滿（僅保留記憶體草稿）";
      }
    }
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        handover.autoCapture = parsed.autoCapture !== false;
        if (parsed.meta) Object.assign(handover.meta, parsed.meta);
        if (Array.isArray(parsed.records)) handover.records = parsed.records;
        if (typeof parsed.docHtml === "string" && parsed.docHtml.trim()) {
          handover.docHtml = parsed.docHtml;
        }
      }
    } catch (_) {
      // Ignore corrupted localStorage
    }
    if (!handover.docHtml) handover.docHtml = defaultDocTemplate();
  }

  function nowTimeStr() {
    return new Date().toLocaleTimeString("zh-TW", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }

  function syncMetaInputs() {
    if ($("handover-title")) $("handover-title").value = handover.meta.title || "";
    if ($("handover-project")) $("handover-project").value = handover.meta.project || "";
    if ($("handover-from")) $("handover-from").value = handover.meta.from || "";
    if ($("handover-to")) $("handover-to").value = handover.meta.to || "";
    if ($("handover-date")) $("handover-date").value = handover.meta.date || "";
    if ($("handover-auto-capture")) $("handover-auto-capture").checked = handover.autoCapture;
  }

  function syncFileFilterOptions() {
    const sel = $("handover-file-filter");
    if (!sel) return;
    const prev = sel.value || "__ALL__";
    const files = Array.from(new Set(handover.records.map((r) => r.filename).filter(Boolean)));
    sel.innerHTML = `<option value="__ALL__">全部資料檔案 (${files.length})</option>`;
    files.forEach((fn) => {
      const opt = document.createElement("option");
      opt.value = fn;
      opt.textContent = fn;
      sel.appendChild(opt);
    });
    sel.value = files.includes(prev) ? prev : "__ALL__";
  }

  function buildRecordHtmlBlock(rec) {
    const safeTitle = escapeHtml(rec.title || rec.methodLabel || "分析紀錄");
    const safeFile = escapeHtml(rec.filename || "未命名資料檔");
    const safeTime = escapeHtml(rec.timestamp || "");

    if (rec.kind === "plot") {
      return `
        <div class="handover-block">
          <p><strong>【圖表】${safeTitle}</strong> <small style="color:#64748b;">（來源：${safeFile} · ${safeTime}）</small></p>
          ${rec.imageDataUrl ? `<p><img src="${rec.imageDataUrl}" alt="${safeTitle}" /></p>` : ""}
          ${rec.summary ? `<p>${escapeHtml(rec.summary)}</p>` : ""}
        </div><p></p>
      `.trim();
    }

    if (rec.kind === "dataset") {
      return `
        <div class="handover-block">
          <p><strong>【資料集】${safeFile}</strong> <small style="color:#64748b;">（${safeTime}）</small></p>
          <p>${escapeHtml(rec.summary || "")}</p>
        </div><p></p>
      `.trim();
    }

    return `
      <div class="handover-block">
        <p><strong>【統計檢定】${safeTitle}</strong> <small style="color:#64748b;">（來源：${safeFile} · ${safeTime}）</small></p>
        ${rec.summary ? `<p><strong>摘要結論：</strong>${escapeHtml(rec.summary)}</p>` : ""}
        ${rec.htmlSnippet || ""}
      </div><p></p>
    `.trim();
  }

  function insertHtmlIntoEditor(htmlChunk) {
    const editor = $("handover-doc-editor");
    if (!editor) return;
    const hadPlaceholder = stripPlaceholderFromEditor(editor);
    editor.focus();
    const sel = window.getSelection();
    if (!hadPlaceholder && sel && sel.rangeCount > 0 && editor.contains(sel.anchorNode)) {
      document.execCommand("insertHTML", false, htmlChunk);
    } else {
      editor.insertAdjacentHTML("beforeend", htmlChunk);
    }
    handover.docHtml = editor.innerHTML;
    saveState();
  }

  const selectedIds = new Set();

  function updateSelectedCount() {
    const validIds = new Set(handover.records.map((r) => r.id));
    Array.from(selectedIds).forEach((id) => {
      if (!validIds.has(id)) selectedIds.delete(id);
    });
    const el = $("handover-selected-count");
    if (el) el.textContent = String(selectedIds.size);
  }

  function renderRecordsList() {
    const listEl = $("handover-records-list");
    const badgeEl = $("handover-count-badge");
    if (!listEl) return;

    syncFileFilterOptions();
    const fileFilter = $("handover-file-filter") ? $("handover-file-filter").value : "__ALL__";
    const typeFilter = $("handover-type-filter") ? $("handover-type-filter").value : "__ALL__";

    const filtered = handover.records.filter((r) => {
      if (fileFilter !== "__ALL__" && r.filename !== fileFilter) return false;
      if (typeFilter !== "__ALL__" && r.kind !== typeFilter) return false;
      return true;
    });

    if (badgeEl) badgeEl.textContent = `${handover.records.length} 筆`;
    updateSelectedCount();

    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="handover-empty-hint">目前篩選條件下尚無紀錄。切換不同檔案或執行不同檢定方法時，結果都會自動累積在這裡，不會互相覆蓋。</div>`;
      return;
    }

    listEl.innerHTML = "";
    filtered.slice().reverse().forEach((rec) => {
      const card = document.createElement("div");
      card.className = "handover-record-card";
      const typeLabel = rec.kind === "plot" ? "圖表" : (rec.kind === "dataset" ? "資料集" : "統計檢定");
      const typeCls = rec.kind === "plot" ? "is-plot" : (rec.kind === "dataset" ? "is-dataset" : "");
      const isChecked = selectedIds.has(rec.id);

      card.innerHTML = `
        <div class="handover-rec-top">
          <div class="handover-rec-badges">
            <label class="handover-rec-check" title="勾選以批次彙整至交接檔">
              <input type="checkbox" class="rec-select-cb" ${isChecked ? "checked" : ""} />
            </label>
            <span class="handover-file-badge" title="${escapeHtml(rec.filename || "")}">${escapeHtml(rec.filename || "未命名")}</span>
            <span class="handover-type-badge ${typeCls}">${typeLabel}</span>
          </div>
          <span class="handover-rec-time">${escapeHtml(rec.timestamp || "")}</span>
        </div>
        <div class="handover-rec-title">${escapeHtml(rec.title || rec.methodLabel || "紀錄")}</div>
        ${rec.summary ? `<div class="handover-rec-summary">${escapeHtml(rec.summary)}</div>` : ""}
        ${rec.imageDataUrl ? `<img class="handover-rec-thumb" src="${rec.imageDataUrl}" alt="${escapeHtml(rec.title || "圖表縮圖")}" />` : ""}
        <div class="handover-rec-actions">
          <button type="button" class="btn btn-primary btn-sm btn-rec-insert">＋ 插入交接檔</button>
          <button type="button" class="btn btn-ghost btn-sm btn-rec-del">刪除</button>
        </div>
      `;

      card.querySelector(".rec-select-cb").addEventListener("change", (e) => {
        if (e.target.checked) selectedIds.add(rec.id);
        else selectedIds.delete(rec.id);
        updateSelectedCount();
      });
      card.querySelector(".btn-rec-insert").addEventListener("click", () => {
        insertHtmlIntoEditor(buildRecordHtmlBlock(rec));
      });
      card.querySelector(".btn-rec-del").addEventListener("click", () => {
        handover.records = handover.records.filter((item) => item.id !== rec.id);
        selectedIds.delete(rec.id);
        saveState();
        renderRecordsList();
      });

      listEl.appendChild(card);
    });
  }

  function compileRecordsList(targetRecords, headingPrefix = "彙整分析紀錄") {
    if (!targetRecords || targetRecords.length === 0) return;

    const editor = $("handover-doc-editor");
    if (editor) stripPlaceholderFromEditor(editor);

    const byFile = new Map();
    targetRecords.forEach((rec) => {
      const fn = rec.filename || "未命名資料檔";
      if (!byFile.has(fn)) byFile.set(fn, []);
      byFile.get(fn).push(rec);
    });

    const fileNames = Array.from(byFile.keys());
    const sections = [
      `<h2>一、納入交接資料檔案摘要（共 ${fileNames.length} 份資料、${targetRecords.length} 筆紀錄）</h2>`,
      `<ul>${fileNames.map((fn) => `<li><strong>${escapeHtml(fn)}</strong>（${byFile.get(fn).length} 筆分析／圖表紀錄）</li>`).join("")}</ul>`,
      `<h2>二、${escapeHtml(headingPrefix)}</h2>`,
    ];
    byFile.forEach((items, fn) => {
      sections.push(`<h3>📁 資料檔案：${escapeHtml(fn)}</h3>`);
      items.forEach((rec) => {
        sections.push(buildRecordHtmlBlock(rec));
      });
    });
    sections.push(`<h2>三、交接補充與待辦事項</h2><p>（可在此直接輸入補充說明或使用上方工具列加入待辦事項）</p>`);

    insertHtmlIntoEditor(sections.join("\n"));
  }

  function compileAllRecordsIntoDoc() {
    compileRecordsList(handover.records, "彙整全部紀錄");
  }

  function compileSelectedRecordsIntoDoc() {
    const picked = handover.records.filter((r) => selectedIds.has(r.id));
    if (picked.length === 0) return;
    compileRecordsList(picked, "已選取分析紀錄彙整");
  }

  function addRecord(entry, { force = false } = {}) {
    if (!force && !handover.autoCapture) return false;
    const id = `rec_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const normalized = {
      id,
      kind: entry.kind || "stat",
      filename: entry.filename || "未命名資料檔",
      title: entry.title || entry.methodLabel || "分析紀錄",
      methodLabel: entry.methodLabel || "",
      summary: entry.summary || "",
      htmlSnippet: entry.htmlSnippet || "",
      imageDataUrl: entry.imageDataUrl || "",
      timestamp: nowTimeStr(),
    };

    // Avoid duplicate consecutive entries with identical title, file and summary within 2 seconds
    const last = handover.records[handover.records.length - 1];
    if (
      !force &&
      last &&
      last.kind === normalized.kind &&
      last.filename === normalized.filename &&
      last.title === normalized.title &&
      last.summary === normalized.summary
    ) {
      return false;
    }

    handover.records.push(normalized);
    if (handover.records.length > 60) {
      handover.records = handover.records.slice(-60);
    }
    saveState();
    renderRecordsList();
    return true;
  }

  function buildStandaloneHtml() {
    const editor = $("handover-doc-editor");
    const bodyHtml = editor ? editor.innerHTML : handover.docHtml;
    const m = handover.meta;
    return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(m.title || "生物統計分析交接報告")}</title>
  <style>
    body { font-family: "Noto Sans TC", "Microsoft JhengHei", sans-serif; color: #1e293b; background: #f8fafc; margin: 0; padding: 32px 18px; line-height: 1.75; }
    .doc { max-width: 920px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 36px 42px; box-shadow: 0 8px 28px rgba(15,23,42,0.06); }
    .doc-header { border-bottom: 2px solid #0f766e; padding-bottom: 16px; margin-bottom: 24px; }
    .doc-header h1 { margin: 0 0 10px; font-size: 24px; color: #0f172a; }
    .meta-line { display: flex; flex-wrap: wrap; gap: 16px; font-size: 13.5px; color: #475569; }
    h2 { font-size: 18px; color: #0f172a; border-bottom: 1px solid #e2e8f0; padding-bottom: 5px; margin-top: 24px; }
    h3 { font-size: 15.5px; color: #0f766e; margin-top: 18px; }
    .handover-block { background: #f8fafc; border: 1px solid #e2e8f0; border-left: 4px solid #0284c7; border-radius: 8px; padding: 14px 16px; margin: 14px 0; }
    .handover-callout { background: #fffbeb; border: 1px solid #fde68a; border-left: 4px solid #d97706; border-radius: 8px; padding: 12px 15px; margin: 12px 0; }
    table { width: 100%; border-collapse: collapse; margin: 10px 0; font-size: 13px; }
    th, td { border: 1px solid #cbd5e1; padding: 6px 9px; text-align: left; }
    th { background: #f1f5f9; }
    img { display: block; max-width: 540px; max-height: 360px; width: auto; height: auto; border: 1px solid #e2e8f0; border-radius: 8px; background: #fff; margin: 10px auto; }
  </style>
</head>
<body>
  <article class="doc">
    <header class="doc-header">
      <h1>${escapeHtml(m.title || "生物統計分析交接報告")}</h1>
      <div class="meta-line">
        <span><strong>專案：</strong>${escapeHtml(m.project || "—")}</span>
        <span><strong>交接人：</strong>${escapeHtml(m.from || "—")}</span>
        <span><strong>接收人：</strong>${escapeHtml(m.to || "—")}</span>
        <span><strong>日期：</strong>${escapeHtml(m.date || "—")}</span>
      </div>
    </header>
    ${bodyHtml}
  </article>
</body>
</html>`;
  }

  function exportMarkdown() {
    const editor = $("handover-doc-editor");
    const clone = editor ? editor.cloneNode(true) : document.createElement("div");
    const m = handover.meta;
    const lines = [
      `# ${m.title || "生物統計分析交接報告"}`,
      `- **專案**：${m.project || "—"}`,
      `- **交接人**：${m.from || "—"}`,
      `- **接收人**：${m.to || "—"}`,
      `- **日期**：${m.date || "—"}`,
      "",
      "---",
      "",
    ];

    function walk(node) {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent;
      if (node.nodeType !== Node.ELEMENT_NODE) return "";
      const tag = node.tagName.toUpperCase();
      const inner = Array.from(node.childNodes).map(walk).join("");
      if (tag === "H2") return `\n## ${inner.trim()}\n\n`;
      if (tag === "H3") return `\n### ${inner.trim()}\n\n`;
      if (tag === "P") return `${inner.trim()}\n\n`;
      if (tag === "LI") return `- ${inner.trim()}\n`;
      if (tag === "UL" || tag === "OL") return `${inner}\n`;
      if (tag === "HR") return `\n---\n\n`;
      if (tag === "STRONG" || tag === "B") return `**${inner}**`;
      if (tag === "EM" || tag === "I") return `*${inner}*`;
      if (tag === "IMG") return `\n![${node.getAttribute("alt") || "Chart"}](chart_embedded.png)\n\n`;
      if (tag === "TABLE") {
        const rows = Array.from(node.querySelectorAll("tr")).map((tr) =>
          Array.from(tr.children).map((cell) => cell.textContent.replace(/\s+/g, " ").trim())
        );
        if (rows.length === 0) return "";
        const mdRows = [
          `| ${rows[0].join(" | ")} |`,
          `| ${rows[0].map(() => "---").join(" | ")} |`,
          ...rows.slice(1).map((r) => `| ${r.join(" | ")} |`),
        ];
        return `\n${mdRows.join("\n")}\n\n`;
      }
      if (tag === "DIV") return `${inner}\n`;
      return inner;
    }

    lines.push(walk(clone).replace(/\n{3,}/g, "\n\n").trim());
    return lines.join("\n");
  }

  function buildWordDocHtml() {
    const editor = $("handover-doc-editor");
    const bodyHtml = editor ? editor.innerHTML : handover.docHtml;
    const m = handover.meta;
    return `\uFEFF<html xmlns:o="urn:schemas-microsoft-com:office:office"
xmlns:w="urn:schemas-microsoft-com:office:word"
xmlns="http://www.w3.org/TR/REC-html40">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(m.title || "生物統計分析交接報告")}</title>
<!--[if gte mso 9]><xml>
<w:WordDocument>
  <w:View>Print</w:View>
  <w:Zoom>100</w:Zoom>
  <w:DoNotOptimizeForBrowser/>
</w:WordDocument>
</xml><![endif]-->
<style>
  @page { size: A4; margin: 2cm; }
  body { font-family: "Noto Sans TC", "Microsoft JhengHei", Calibri, sans-serif; color: #1e293b; font-size: 11pt; line-height: 1.6; }
  h1 { font-size: 18pt; color: #0f172a; margin-bottom: 6pt; border-bottom: 2pt solid #0f766e; padding-bottom: 6pt; }
  .meta-table { width: 100%; border-collapse: collapse; margin-bottom: 14pt; font-size: 10pt; }
  .meta-table td { border: 1pt solid #cbd5e1; padding: 5pt 8pt; background: #f8fafc; }
  h2 { font-size: 14pt; color: #0f172a; border-bottom: 1pt solid #cbd5e1; padding-bottom: 3pt; margin-top: 16pt; }
  h3 { font-size: 12pt; color: #0f766e; margin-top: 12pt; }
  table { width: 100%; border-collapse: collapse; margin: 8pt 0; font-size: 9.5pt; }
  th, td { border: 1pt solid #94a3b8; padding: 4pt 7pt; text-align: left; }
  th { background: #f1f5f9; font-weight: bold; }
  .handover-block { border: 1pt solid #cbd5e1; border-left: 3pt solid #0284c7; padding: 8pt 10pt; margin: 10pt 0; background: #f8fafc; }
  .handover-callout { border: 1pt solid #fcd34d; border-left: 3pt solid #d97706; padding: 8pt 10pt; margin: 10pt 0; background: #fffbeb; }
  img { max-width: 480px; height: auto; }
</style>
</head>
<body>
  <h1>${escapeHtml(m.title || "生物統計分析交接報告")}</h1>
  <table class="meta-table">
    <tr>
      <td><strong>研究／試驗專案：</strong>${escapeHtml(m.project || "—")}</td>
      <td><strong>交接日期：</strong>${escapeHtml(m.date || "—")}</td>
    </tr>
    <tr>
      <td><strong>交接人 (From)：</strong>${escapeHtml(m.from || "—")}</td>
      <td><strong>接收人 (To)：</strong>${escapeHtml(m.to || "—")}</td>
    </tr>
  </table>
  ${bodyHtml}
</body>
</html>`;
  }

  function downloadBlob(content, filename, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function bindHandoverEvents() {
    loadState();
    syncMetaInputs();

    const editor = $("handover-doc-editor");
    if (editor) {
      editor.innerHTML = handover.docHtml;
      editor.addEventListener("input", () => {
        handover.docHtml = editor.innerHTML;
        saveState();
      });
    }

    [
      ["handover-title", "title"],
      ["handover-project", "project"],
      ["handover-from", "from"],
      ["handover-to", "to"],
      ["handover-date", "date"],
    ].forEach(([elId, key]) => {
      const el = $(elId);
      if (el) {
        el.addEventListener("input", () => {
          handover.meta[key] = el.value;
          saveState();
        });
      }
    });

    if ($("handover-auto-capture")) {
      $("handover-auto-capture").addEventListener("change", (e) => {
        handover.autoCapture = e.target.checked;
        saveState();
      });
    }

    if ($("handover-file-filter")) $("handover-file-filter").addEventListener("change", renderRecordsList);
    if ($("handover-type-filter")) $("handover-type-filter").addEventListener("change", renderRecordsList);

    document.querySelectorAll(".handover-cmd-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (editor) editor.focus();
        document.execCommand(btn.dataset.cmd, false, btn.dataset.val || null);
        if (editor) {
          handover.docHtml = editor.innerHTML;
          saveState();
        }
      });
    });

    if ($("btn-handover-insert-table")) {
      $("btn-handover-insert-table").addEventListener("click", () => {
        insertHtmlIntoEditor(`
          <table>
            <thead><tr><th>項目</th><th>指標／數值</th><th>備註說明</th></tr></thead>
            <tbody>
              <tr><td>項目 1</td><td>—</td><td>請編輯內容</td></tr>
              <tr><td>項目 2</td><td>—</td><td>請編輯內容</td></tr>
            </tbody>
          </table><p></p>
        `.trim());
      });
    }

    if ($("btn-handover-insert-callout")) {
      $("btn-handover-insert-callout").addEventListener("click", () => {
        insertHtmlIntoEditor(`<div class="handover-callout"><strong>交接提醒：</strong>請在此輸入需要接手人特別留意的事項。</div><p></p>`);
      });
    }

    if ($("btn-handover-insert-todo")) {
      $("btn-handover-insert-todo").addEventListener("click", () => {
        insertHtmlIntoEditor(`<ul><li>[ ] 待確認項目 1</li><li>[ ] 待確認項目 2</li></ul><p></p>`);
      });
    }

    if ($("btn-handover-select-all")) {
      $("btn-handover-select-all").addEventListener("click", () => {
        const fileFilter = $("handover-file-filter") ? $("handover-file-filter").value : "__ALL__";
        const typeFilter = $("handover-type-filter") ? $("handover-type-filter").value : "__ALL__";
        handover.records.forEach((r) => {
          if ((fileFilter === "__ALL__" || r.filename === fileFilter) && (typeFilter === "__ALL__" || r.kind === typeFilter)) {
            selectedIds.add(r.id);
          }
        });
        renderRecordsList();
      });
    }

    if ($("btn-handover-select-none")) {
      $("btn-handover-select-none").addEventListener("click", () => {
        selectedIds.clear();
        renderRecordsList();
      });
    }

    if ($("btn-handover-compile-selected")) {
      $("btn-handover-compile-selected").addEventListener("click", compileSelectedRecordsIntoDoc);
    }

    if ($("btn-handover-compile-all")) {
      $("btn-handover-compile-all").addEventListener("click", compileAllRecordsIntoDoc);
    }

    if ($("btn-handover-clear-records")) {
      $("btn-handover-clear-records").addEventListener("click", () => {
        handover.records = [];
        selectedIds.clear();
        saveState();
        renderRecordsList();
      });
    }

    if ($("btn-handover-export-word")) {
      $("btn-handover-export-word").addEventListener("click", () => {
        const wordHtml = buildWordDocHtml();
        const safeName = (handover.meta.title || "handover_report").replace(/[^\w\u4e00-\u9fff-]+/g, "_");
        downloadBlob(wordHtml, `${safeName}_${handover.meta.date || "report"}.doc`, "application/msword;charset=utf-8");
      });
    }

    if ($("btn-handover-export-html")) {
      $("btn-handover-export-html").addEventListener("click", () => {
        const html = buildStandaloneHtml();
        const safeName = (handover.meta.title || "handover_report").replace(/[^\w\u4e00-\u9fff-]+/g, "_");
        downloadBlob(html, `${safeName}_${handover.meta.date || "report"}.html`, "text/html;charset=utf-8");
      });
    }

    if ($("btn-handover-export-md")) {
      $("btn-handover-export-md").addEventListener("click", () => {
        const md = exportMarkdown();
        const safeName = (handover.meta.title || "handover_report").replace(/[^\w\u4e00-\u9fff-]+/g, "_");
        downloadBlob(md, `${safeName}_${handover.meta.date || "report"}.md`, "text/markdown;charset=utf-8");
      });
    }

    if ($("btn-handover-print")) {
      $("btn-handover-print").addEventListener("click", () => window.print());
    }

    if ($("btn-handover-copy-text")) {
      $("btn-handover-copy-text").addEventListener("click", async () => {
        const txt = editor ? editor.innerText : "";
        try {
          await navigator.clipboard.writeText(txt);
          const statusEl = $("handover-save-status");
          if (statusEl) statusEl.textContent = "已複製純文字到剪貼簿";
        } catch (_) {}
      });
    }

    if ($("btn-handover-reset-doc")) {
      $("btn-handover-reset-doc").addEventListener("click", () => {
        handover.docHtml = defaultDocTemplate();
        if (editor) editor.innerHTML = handover.docHtml;
        saveState();
      });
    }

    renderRecordsList();
  }

  const bridge = {
    addRecord,
    loadCsvText(_csvText, filename) {
      if (filename) {
        addRecord({
          kind: "dataset",
          filename,
          title: `載入／更新資料檔：${filename}`,
          summary: `已於 ${nowTimeStr()} 載入或更新資料工作表「${filename}」。`,
        });
      }
    },
    refresh: renderRecordsList,
  };

  window.HandoverBridge = bridge;
  window.DashboardBridge = bridge;

  document.addEventListener("DOMContentLoaded", bindHandoverEvents);
})();
