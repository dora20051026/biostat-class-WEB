/* ============================================================
   BioStat Studio — Frontend Controller & Pyodide Bridge
   ============================================================ */

(function () {
  "use strict";

  const PALETTE_SWATCHES = {
    impressionist: ["#BDD2DF", "#C4D6C6", "#F1E3C3", "#E7B9AC", "#9AB8CA", "#A2BEAA"],
    npg: ["#E64B35", "#4DBBD5", "#00A087", "#3C5488", "#F39B7F", "#8491B4"],
    aaas: ["#3B4992", "#EE0000", "#008B45", "#631879", "#008280", "#BB0021"],
    lancet: ["#00468B", "#ED0000", "#42B540", "#0099B4", "#925E9F", "#FDAF91"],
    nejm: ["#BC3C29", "#0072B5", "#E18727", "#20854E", "#7876B1", "#6F99AD"],
    okabe_ito: ["#0072B2", "#E69F00", "#009E73", "#D55E00", "#CC79A7", "#56B4E9"],
    deep: ["#4C72B0", "#DD8452", "#55A868", "#C44E52", "#8172B3", "#937860"],
    muted: ["#4878D0", "#EE854A", "#6ACC64", "#D65F5F", "#956CB4", "#8C613C"],
    Set2: ["#66C2A5", "#FC8D62", "#8DA0CB", "#E78AC3", "#A6D854", "#FFD92F"],
    pastel: ["#A1C9F4", "#FFB482", "#8DE5A1", "#FF9F9B", "#D0BBFF", "#DEBB9B"],
    viridis: ["#440154", "#3B528B", "#21918C", "#5EC962", "#FDE725"],
    mako: ["#0B0405", "#35264C", "#386B94", "#38AAAC", "#A1DEC0"],
    grayscale: ["#1E293B", "#475569", "#64748B", "#94A3B8", "#CBD5E1"],
  };

  const state = {
    pyodide: null,
    ready: false,
    datasetName: "",
    summary: null,
    workbook: null,
    previewPage: 1,
    previewPageSize: 25,
    activeTab: "data",
    activeMethod: "desc",
    activeChart: "barplot",
    plotterMeta: {},
    barOrder: [],
    barBrackets: [],
    cjkLoaded: false,
    cjkLoading: false,
    plotDebounceTimer: null,
    plotRenderedOnce: false,
    cleanLogs: [],
  };

  const $ = (id) => document.getElementById(id);

  // ==================== Utilities ====================
  function escapeHtml(str) {
    if (str === null || str === undefined) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtNum(val, digits = 3) {
    if (val === null || val === undefined || Number.isNaN(Number(val))) return "—";
    const num = Number(val);
    if (!Number.isFinite(num)) return "∞";
    return num.toFixed(digits);
  }

  function showToast(msg, type = "info") {
    const container = $("toast-container");
    const el = document.createElement("div");
    el.className = `toast toast-${type}`;
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 0.25s ease";
      setTimeout(() => el.remove(), 260);
    }, 3400);
  }

  function setProgress(pct, title, detail) {
    $("pyodide-progress-bar").style.width = `${pct}%`;
    if (title) $("pyodide-progress-title").textContent = title;
    if (detail) $("pyodide-progress-detail").textContent = detail;
  }

  function setEngineStatus(mode, text) {
    const badge = $("engine-status");
    badge.className = `engine-badge status-${mode}`;
    $("engine-status-text").textContent = text;
  }

  async function callPython(fnName, ...args) {
    if (!state.ready || !state.pyodide) {
      throw new Error("Python 引擎尚未就緒，請稍候片刻。");
    }
    const fn = state.pyodide.globals.get(fnName);
    if (!fn) {
      throw new Error(`找不到 Python 函式：${fnName}`);
    }
    try {
      const res = fn(...args);
      return typeof res === "string" ? res : String(res);
    } finally {
      if (fn && typeof fn.destroy === "function") fn.destroy();
    }
  }

  // ==================== Pyodide Initialization ====================
  async function initPyodide() {
    try {
      setProgress(15, "步驟 1/4：下載並啟動 Pyodide WebAssembly 引擎...", "正在初始化瀏覽器端 Python 執行環境...");
      setEngineStatus("loading", "載入 Pyodide...");

      // Wait for deferred pyodide script if still loading (up to 20s)
      let retries = 0;
      while (typeof window.loadPyodide !== "function" && retries < 200) {
        await new Promise((r) => setTimeout(r, 100));
        retries++;
      }
      if (typeof window.loadPyodide !== "function") {
        throw new Error("無法載入 Pyodide CDN 腳本（cdn.jsdelivr.net），請確認網路連線或防火牆設定。");
      }

      state.pyodide = await window.loadPyodide({
        indexURL: "https://cdn.jsdelivr.net/pyodide/v0.26.4/full/",
      });

      setProgress(48, "步驟 2/4：載入科學計算套件（pandas · scipy · matplotlib）...", "使用預編譯 WebAssembly 套件，載入後可離線高速執行。");
      setEngineStatus("loading", "載入 pandas / scipy...");
      await state.pyodide.loadPackage(["pandas", "scipy", "matplotlib", "micropip"]);

      setProgress(76, "步驟 3/4：安裝 seaborn 繪圖引擎...", "正在準備可投稿級統計繪圖函式庫...");
      setEngineStatus("loading", "載入 seaborn...");
      try {
        await state.pyodide.loadPackage("seaborn");
      } catch (_e) {
        await state.pyodide.runPythonAsync(`
          import micropip
          await micropip.install("seaborn")
        `);
      }

      setProgress(92, "步驟 4/4：載入 BioStat Studio 統計核心...", "正在驗證統計檢定與繪圖模組...");
      let engineSource = "";
      try {
        const resp = await fetch("./py/biostat_engine.py");
        if (resp.ok) {
          engineSource = await resp.text();
        }
      } catch (_fetchErr) {
        // Expected when opened directly via file:// protocol due to browser CORS
      }
      if (!engineSource && typeof window.BIOSTAT_ENGINE_PY === "string") {
        engineSource = window.BIOSTAT_ENGINE_PY;
      } else if (!engineSource && typeof window.BIOSTAT_ENGINE_SOURCE === "string") {
        engineSource = window.BIOSTAT_ENGINE_SOURCE;
      }
      if (!engineSource) {
        throw new Error("無法讀取統計引擎程式碼（py/biostat_engine.py）。");
      }
      await state.pyodide.runPythonAsync(engineSource);
      await loadPlottersCatalog();

      state.ready = true;
      setProgress(100, "Python 科學計算環境已就緒！", "pandas、scipy、matplotlib、seaborn 載入完成。");
      setEngineStatus("ready", "Python 引擎就緒");

      $("btn-load-sample").disabled = false;
      $("btn-load-sample-header").disabled = false;

      setTimeout(() => {
        $("pyodide-banner").classList.add("hidden");
      }, 650);

      showToast("Python 引擎就緒！可上傳檔案或一鍵載入範例資料。", "success");
      if (state.pendingCsv) {
        const pending = state.pendingCsv;
        state.pendingCsv = null;
        await loadCsvIntoEngine(pending.text, pending.name, { syncDash: false });
      }
    } catch (err) {
      console.error("Pyodide init failed:", err);
      setEngineStatus("error", "引擎載入失敗");
      $("pyodide-progress-title").textContent = "Pyodide 初始化失敗";
      $("pyodide-progress-detail").textContent = err.message || String(err);
      showToast(`引擎初始化失敗：${err.message}`, "error");
    }
  }

  // ==================== Optional CJK Font Loader ====================
  function containsCJK(text) {
    return /[\u3400-\u9FFF\uF900-\uFAFF]/.test(text || "");
  }

  async function ensureCJKFontIfNeeded(cfg) {
    if (state.cjkLoaded || state.cjkLoading) return;
    const needsCjk =
      cfg.font_family === "Noto Sans TC" ||
      containsCJK(cfg.title) ||
      containsCJK(cfg.xlabel) ||
      containsCJK(cfg.ylabel) ||
      containsCJK(cfg.x_col) ||
      containsCJK(cfg.y_col) ||
      containsCJK(cfg.hue_col);

    if (!needsCjk) return;

    state.cjkLoading = true;
    try {
      showToast("偵測到中文標籤／字型，正在背景載入 Noto Sans TC 字型檔...", "info");
      const urls = [
        "https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/notosanstc/NotoSansTC%5Bwght%5D.ttf",
        "https://cdn.jsdelivr.net/gh/notofonts/noto-cjk@main/Sans/SubsetOTF/TC/NotoSansTC-Regular.otf",
      ];
      let buf = null;
      let fname = "NotoSansTC.ttf";
      for (const u of urls) {
        try {
          const r = await fetch(u);
          if (r.ok) {
            buf = await r.arrayBuffer();
            fname = u.endsWith(".otf") ? "NotoSansTC.otf" : "NotoSansTC.ttf";
            break;
          }
        } catch (_e) {
          // try fallback
        }
      }
      if (buf) {
        const bytes = new Uint8Array(buf);
        const pyFn = state.pyodide.globals.get("register_cjk_font_bytes");
        pyFn(bytes, fname);
        pyFn.destroy();
        state.cjkLoaded = true;
        showToast("已載入 Noto Sans TC 中文字型！", "success");
      } else {
        showToast("中文字型下載失敗，將先使用預設字型渲染。", "warn");
      }
    } catch (e) {
      console.warn("CJK font load error:", e);
    } finally {
      state.cjkLoading = false;
    }
  }

  // ==================== Workflow Helpers ====================
  function showWorkflowLoader(text) {
    $("workflow-loader-text").textContent = text;
    $("workflow-loader").classList.remove("hidden");
  }

  function hideWorkflowLoader() {
    $("workflow-loader").classList.add("hidden");
  }

  function switchPrimaryTab(target) {
    state.activeTab = target;
    document.body.dataset.step = target;
    document.querySelectorAll(".nav-tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === target));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `panel-${target}`));
    window.scrollTo({ top: 0, behavior: "smooth" });

    if (target === "plot" && state.summary && !state.plotRenderedOnce) {
      renderPlot();
    } else if (target === "dashboard" && window.DashboardBridge) {
      window.DashboardBridge.refresh();
    }
  }

  function focusElementsWithGlow(elements, scrollTarget = null) {
    if (scrollTarget && typeof scrollTarget.getBoundingClientRect === "function") {
      const headerEl = document.querySelector(".app-header");
      const offset = (headerEl ? headerEl.offsetHeight : 110) + 14;
      const top = Math.max(0, window.scrollY + scrollTarget.getBoundingClientRect().top - offset);
      window.scrollTo({ top, behavior: "smooth" });
    } else {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
    elements.forEach((el) => {
      if (!el) return;
      el.classList.remove("workflow-focus-glow");
      // Force reflow so repeated transitions replay the animation
      void el.offsetWidth;
      el.classList.add("workflow-focus-glow");
      setTimeout(() => el.classList.remove("workflow-focus-glow"), 1700);
    });
  }

  // ==================== Tab 1: Data Upload & Cleaning ====================
  async function loadCsvIntoEngine(csvText, filename, { syncDash = true, autoAdvance = true } = {}) {
    if (!state.ready) {
      showToast("請稍候，Python 引擎正在初始化中...", "warn");
      return;
    }
    showWorkflowLoader("資料處理中（自動辨識欄位型別）...");
    try {
      const cleanedText = csvText.replace(/^\uFEFF/, "");
      const jsonStr = await callPython("load_csv_text", cleanedText);
      const summary = JSON.parse(jsonStr);
      if (summary.error) throw new Error(summary.error);

      state.datasetName = filename;
      state.summary = summary;
      state.previewPage = 1;
      state.cleanLogs = [`載入資料集「${filename}」（${summary.rows} 列 × ${summary.cols} 欄，缺失儲存格 ${summary.total_missing} 個）`];
      state.plotRenderedOnce = false;

      // Default missing-value handling: keep all rows intact and only exclude missing cells per variable (Pairwise)
      $("clean-strategy").value = "pairwise";
      $("clean-constant-wrap").classList.add("hidden");
      if (summary.total_missing > 0) {
        state.cleanLogs.unshift(`預設策略：保留全體 ${summary.rows} 列資料，統計與繪圖時僅排除該欄位缺失的那幾筆（Pairwise）。`);
      }

      renderDataUI();
      populateAllVariableSelectors();
      if (syncDash && window.DashboardBridge) {
        window.DashboardBridge.loadCsvText(cleanedText, filename);
      }

      if (autoAdvance) {
        $("step1-next-text").textContent = `資料已備妥（${state.summary.rows} 列 × ${state.summary.cols} 欄，分析時僅排除該欄位缺失的那幾筆），檢視下方摘要後即可前往統計檢定。`;
        $("step1-next-bar").classList.remove("hidden");
        requestAnimationFrame(() => {
          focusElementsWithGlow([$("step1-next-bar")], $("step1-next-bar"));
          $("btn-confirm-step1").focus({ preventScroll: true });
        });
        showToast(`資料處理完成（${state.summary.rows} 列 × ${state.summary.cols} 欄），請檢視後點擊「確認並前往 02. 統計檢定」。`, "success");
      } else {
        showToast(`已成功載入 ${filename}（${state.summary.rows} 列 × ${state.summary.cols} 欄）`, "success");
        if (state.activeTab === "plot") renderPlot();
      }
    } catch (err) {
      console.error(err);
      showToast(`資料載入失敗：${err.message}`, "error");
    } finally {
      hideWorkflowLoader();
    }
  }

  window.BioStatSyncCsv = function (csvText, filename) {
    if (state.ready) {
      loadCsvIntoEngine(csvText, filename, { syncDash: false, autoAdvance: false });
    } else {
      state.pendingCsv = { text: csvText, name: filename };
    }
  };

  async function decodeCsvFileText(file) {
    const buf = await file.arrayBuffer();
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(buf);
    } catch (_e) {
      try {
        return new TextDecoder("big5").decode(buf);
      } catch (_e2) {
        return new TextDecoder("utf-8").decode(buf);
      }
    }
  }

  function registerDatasetEntry(name, csvText) {
    if (!state.datasets) state.datasets = [];
    const existing = state.datasets.find((d) => d.name === name);
    if (existing) {
      existing.csvText = csvText;
    } else {
      state.datasets.push({ name, csvText });
    }
  }

  async function removeDatasetByName(targetName) {
    if (!state.datasets || state.datasets.length === 0) return;
    state.datasets = state.datasets.filter((d) => d.name !== targetName);

    if (state.datasets.length > 0) {
      const stillActive = state.datasets.some((d) => d.name === state.datasetName);
      if (stillActive) {
        renderMultiFileBar(state.datasetName);
        showToast(`已刪除「${targetName}」。`, "info");
      } else {
        const next = state.datasets[0];
        renderMultiFileBar(next.name);
        await loadCsvIntoEngine(next.csvText, next.name, { autoAdvance: false });
        showToast(`已刪除「${targetName}」，並切換至「${next.name}」。`, "info");
      }
    } else {
      await resetWorkspaceToEmpty();
      showToast(`已刪除「${targetName}」，目前無載入中的資料檔案。`, "info");
    }
  }

  function renderMultiFileBar(activeName) {
    const bar = $("multi-file-bar");
    const listEl = $("multi-file-list");
    const mergeBtn = $("btn-merge-datasets");
    const clearBtn = $("btn-clear-datasets");
    if (!state.datasets || state.datasets.length === 0) {
      bar.classList.add("hidden");
      listEl.innerHTML = "";
      return;
    }

    listEl.innerHTML = "";
    state.datasets.forEach((d) => {
      const isActive = d.name === activeName;
      const chip = document.createElement("div");
      chip.className = `file-chip${isActive ? " active" : ""}`;
      chip.innerHTML = `
        <button type="button" class="file-chip-name" title="切換至此檔案">${escapeHtml(d.name)}</button>
        <button type="button" class="file-chip-del" aria-label="刪除 ${escapeHtml(d.name)}" title="刪除此檔案">×</button>
      `;
      chip.querySelector(".file-chip-name").addEventListener("click", async () => {
        if (state.datasetName !== d.name) {
          renderMultiFileBar(d.name);
          await loadCsvIntoEngine(d.csvText, d.name, { autoAdvance: false });
        }
      });
      chip.querySelector(".file-chip-del").addEventListener("click", (e) => {
        e.stopPropagation();
        removeDatasetByName(d.name);
      });
      listEl.appendChild(chip);
    });

    const multi = state.datasets.length >= 2;
    mergeBtn.classList.toggle("hidden", !multi);
    clearBtn.classList.toggle("hidden", !multi);
    bar.classList.remove("hidden");
  }

  async function resetWorkspaceToEmpty() {
    if (state.ready) {
      try {
        await callPython("clear_dataset");
      } catch (_e) {
        // ignore
      }
    }
    state.datasetName = "";
    state.summary = null;
    state.workbook = null;
    state.previewPage = 1;
    state.cleanLogs = [];
    state.plotRenderedOnce = false;

    $("dataset-pill").classList.add("hidden");
    $("excel-sheet-bar").classList.add("hidden");
    $("multi-file-bar").classList.add("hidden");
    $("step1-next-bar").classList.add("hidden");
    $("step2-next-bar").classList.add("hidden");
    $("dataset-status-sub").textContent = "尚未載入資料集";
    ["kpi-rows", "kpi-cols", "kpi-numeric", "kpi-categorical", "kpi-missing", "kpi-complete"].forEach((id) => {
      $(id).textContent = "—";
    });
    $("btn-export-clean-csv").disabled = true;
    $("data-workspace").classList.add("hidden");
    $("stats-empty-guard").classList.remove("hidden");
    $("stats-workspace").classList.add("hidden");
    $("stats-results").innerHTML = `<div class="card result-placeholder"><p>設定上方變數參數後，系統將自動計算並顯示標準期刊表格與 APA 格式摘要。</p></div>`;
    $("plot-empty-guard").classList.remove("hidden");
    $("plot-workspace").classList.add("hidden");
    $("plot-synced-stats").classList.add("hidden");
    $("plot-preview-img").classList.add("hidden");
    $("btn-download-png").disabled = true;
    $("btn-download-svg").disabled = true;
  }

  async function handleFileUpload(fileOrList) {
    if (!fileOrList) return;
    const files = fileOrList instanceof FileList || Array.isArray(fileOrList) ? Array.from(fileOrList) : [fileOrList];
    if (files.length === 0) return;

    if (!state.ready) {
      showToast("Python 引擎尚未載入完成，請於上方顯示就緒後再上傳。", "warn");
      return;
    }

    $("excel-sheet-bar").classList.add("hidden");
    state.workbook = null;
    if (!state.datasets) state.datasets = [];

    const newlyLoaded = [];
    for (const file of files) {
      const name = file.name;
      const ext = name.split(".").pop().toLowerCase();
      if (ext === "csv" || ext === "txt") {
        const text = await decodeCsvFileText(file);
        registerDatasetEntry(name, text);
        newlyLoaded.push({ name, csvText: text });
      } else if (ext === "xlsx" || ext === "xls") {
        if (typeof window.XLSX === "undefined") {
          showToast("Excel 解析元件（SheetJS）尚未載入，請檢查網路連線。", "error");
          continue;
        }
        const buf = await file.arrayBuffer();
        const wb = window.XLSX.read(buf, { type: "array" });
        if (files.length === 1) {
          state.workbook = { wb, filename: name };
          const sheetSelect = $("excel-sheet-select");
          sheetSelect.innerHTML = "";
          wb.SheetNames.forEach((sn) => {
            const opt = document.createElement("option");
            opt.value = sn;
            opt.textContent = sn;
            sheetSelect.appendChild(opt);
          });
          if (wb.SheetNames.length > 1) {
            $("excel-sheet-bar").classList.remove("hidden");
          }
        }
        wb.SheetNames.forEach((sn) => {
          const csv = window.XLSX.utils.sheet_to_csv(wb.Sheets[sn], { blankrows: false });
          const entryName = wb.SheetNames.length > 1 ? `${name} [${sn}]` : name;
          registerDatasetEntry(entryName, csv);
          newlyLoaded.push({ name: entryName, csvText: csv });
        });
      } else {
        showToast(`不支援的檔案格式：${name}（僅支援 CSV 與 Excel）`, "error");
      }
    }

    if (newlyLoaded.length === 0) return;

    const primary = newlyLoaded[0];
    renderMultiFileBar(primary.name);
    await loadCsvIntoEngine(primary.csvText, primary.name, { autoAdvance: files.length === 1 });
    if (files.length > 1) {
      showToast(`已一次載入 ${newlyLoaded.length} 份資料表！您可切換檔案或點擊「縱向合併全部檔案」。`, "success");
    }
  }

  function renderDataUI() {
    const s = state.summary;
    if (!s || !s.loaded) return;

    // Header pill
    $("dataset-pill").classList.remove("hidden");
    $("dataset-pill-name").textContent = state.datasetName;
    $("dataset-pill-meta").textContent = `${s.rows}×${s.cols} · NA:${s.total_missing}`;

    // KPI Cards
    const contN = (s.continuous_cols || []).length;
    const ordN = (s.ordinal_cols || []).length;
    const nomN = (s.nominal_cols || []).length;
    const idN = (s.id_cols || []).length;
    $("dataset-status-sub").textContent = `目前工作表：${state.datasetName}（連續 ${contN} · 次序 ${ordN} · 名目 ${nomN} · 識別碼 ${idN}）`;
    $("kpi-rows").textContent = s.rows.toLocaleString();
    $("kpi-cols").textContent = s.cols.toLocaleString();
    $("kpi-numeric").textContent = s.numeric_cols.length;
    $("kpi-categorical").textContent = s.categorical_cols.length;
    $("kpi-missing").textContent = `${s.total_missing} (${s.missing_pct}%)`;
    $("kpi-complete").textContent = `${s.complete_rows} (${s.rows ? ((s.complete_rows / s.rows) * 100).toFixed(1) : 0}%)`;

    const missBox = $("kpi-missing").closest(".kpi-box");
    missBox.classList.toggle("zero", s.total_missing === 0);

    $("btn-export-clean-csv").disabled = false;
    $("data-workspace").classList.remove("hidden");
    $("stats-empty-guard").classList.add("hidden");
    $("stats-workspace").classList.remove("hidden");
    $("plot-empty-guard").classList.add("hidden");
    $("plot-workspace").classList.remove("hidden");

    renderSchemaTable();
    renderCleanColPicker();
    renderCleanLogs();
    renderPreviewTable();
  }

  function renderSchemaTable() {
    const tbody = $("schema-tbody");
    tbody.innerHTML = "";

    state.summary.schema.forEach((col) => {
      const tr = document.createElement("tr");
      const missCls = col.missing_n > 0 ? "has-miss" : "no-miss";
      const exStr = col.examples.map((v) => escapeHtml(v)).join(", ");
      const scale = col.scale || (col.type === "numeric" ? "continuous" : "nominal");
      const scaleLabels = {
        continuous: "連續 (Continuous)",
        ordinal: "次序 (Ordinal)",
        nominal: "名目 (Nominal)",
        id: "識別碼 (ID)"
      };

      tr.innerHTML = `
        <td><strong>${escapeHtml(col.name)}</strong></td>
        <td>
          <select class="type-select-sm scale-${scale}" data-col="${escapeHtml(col.name)}">
            <option value="continuous" ${scale === "continuous" ? "selected" : ""}>連續 (Continuous)</option>
            <option value="ordinal" ${scale === "ordinal" ? "selected" : ""}>次序 (Ordinal)</option>
            <option value="nominal" ${scale === "nominal" ? "selected" : ""}>名目 (Nominal)</option>
            <option value="id" ${scale === "id" ? "selected" : ""}>識別碼 (ID)</option>
          </select>
        </td>
        <td class="num-col">${col.valid_n}</td>
        <td class="num-col"><span class="miss-pill ${missCls}">${col.missing_n} (${col.missing_pct}%)</span></td>
        <td class="num-col">${col.unique_n}</td>
        <td style="color: var(--text-muted); max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${exStr}">${exStr || "—"}</td>
      `;

      const sel = tr.querySelector("select");
      sel.addEventListener("change", async (e) => {
        const colName = e.target.dataset.col;
        const newScale = e.target.value;
        try {
          const res = JSON.parse(await callPython("set_column_scale", colName, newScale));
          if (res.error) {
            showToast(res.error, "error");
            renderSchemaTable();
            return;
          }
          state.summary = res;
          state.cleanLogs.unshift(`欄位「${colName}」尺度已切換為 ${scaleLabels[newScale] || newScale}`);
          renderDataUI();
          populateAllVariableSelectors();
          showToast(`已更新欄位「${colName}」測量尺度。`, "success");
        } catch (err) {
          showToast(err.message, "error");
        }
      });

      tbody.appendChild(tr);
    });
  }

  function renderCleanColPicker() {
    const singleSel = $("clean-single-col");
    if (singleSel) {
      const prevSingle = singleSel.value;
      singleSel.innerHTML = "";
      state.summary.schema.forEach((col) => {
        const opt = document.createElement("option");
        opt.value = col.name;
        opt.textContent = `${col.name} (NA: ${col.missing_n})`;
        singleSel.appendChild(opt);
      });
      const colNames = state.summary.schema.map((c) => c.name);
      if (prevSingle && colNames.includes(prevSingle)) {
        singleSel.value = prevSingle;
      } else if (colNames.includes("MSLN")) {
        singleSel.value = "MSLN";
      } else {
        const firstMiss = state.summary.schema.find((c) => c.missing_n > 0);
        if (firstMiss) singleSel.value = firstMiss.name;
      }
    }

    const picker = $("clean-col-picker");
    const prevChecked = new Set(
      Array.from(picker.querySelectorAll("input:checked")).map((i) => i.value)
    );
    const hasExisting = picker.querySelectorAll("input").length > 0;
    picker.innerHTML = "";
    state.summary.schema.forEach((col) => {
      const lbl = document.createElement("label");
      lbl.className = "checkbox-inline";
      const isChecked = hasExisting ? prevChecked.has(col.name) : col.missing_n > 0;
      lbl.innerHTML = `
        <input type="checkbox" value="${escapeHtml(col.name)}" ${isChecked ? "checked" : ""} />
        <span>${escapeHtml(col.name)} <small style="color:var(--text-muted)">(NA: ${col.missing_n})</small></span>
      `;
      lbl.querySelector("input").addEventListener("change", () => {
        if ($("clean-scope").value === "selected") {
          applyCleaningInBackground();
        }
      });
      picker.appendChild(lbl);
    });
  }

  function renderCleanLogs() {
    const ul = $("clean-log-list");
    ul.innerHTML = "";
    if (state.cleanLogs.length === 0) {
      ul.innerHTML = `<li class="muted">尚無清理操作</li>`;
      return;
    }
    state.cleanLogs.slice(0, 12).forEach((entry) => {
      const li = document.createElement("li");
      li.textContent = entry;
      ul.appendChild(li);
    });
  }

  async function renderPreviewTable() {
    if (!state.summary) return;
    const onlyMissing = $("preview-only-missing").checked;
    const data = JSON.parse(
      await callPython("get_preview_page", state.previewPage, state.previewPageSize, onlyMissing)
    );

    state.previewPage = data.page;
    $("page-indicator").textContent = `${data.page} / ${data.total_pages}`;
    $("btn-page-prev").disabled = data.page <= 1;
    $("btn-page-next").disabled = data.page >= data.total_pages;

    $("preview-meta").textContent = onlyMissing
      ? `僅顯示含缺失值的觀測列：共 ${data.total_rows} 列`
      : `共 ${data.total_rows} 列（每頁顯示 ${state.previewPageSize} 列，缺失值以 NA 標籤標示）`;

    const thead = $("preview-thead");
    thead.innerHTML = `<tr><th class="num-col">#</th>${data.columns.map((c) => `<th>${escapeHtml(c)}</th>`).join("")}</tr>`;

    const tbody = $("preview-tbody");
    tbody.innerHTML = "";
    if (data.rows.length === 0) {
      tbody.innerHTML = `<tr><td colspan="${data.columns.length + 1}" style="text-align:center; padding: 24px; color: var(--text-muted); font-family: var(--font-sans);">目前篩選條件下無資料列</td></tr>`;
      return;
    }

    data.rows.forEach((r) => {
      const tr = document.createElement("tr");
      const cells = r.values
        .map((v) => (v === null || v === undefined ? `<td><span class="na-badge">NA</span></td>` : `<td>${escapeHtml(v)}</td>`))
        .join("");
      tr.innerHTML = `<td class="num-col" style="color:var(--text-muted)">${r.index}</td>${cells}`;
      tbody.appendChild(tr);
    });
  }

  // ==================== Variable Selector Population ====================
  const SCALE_SHORT_LABELS = {
    continuous: "連續",
    ordinal: "次序",
    nominal: "名目",
    id: "識別碼",
  };

  function fillSelect(selectEl, items, { emptyLabel = null, preferred = null, showScale = true } = {}) {
    const prev = selectEl.value;
    selectEl.innerHTML = "";
    if (emptyLabel !== null) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = emptyLabel;
      selectEl.appendChild(opt);
    }
    const schemaMap = new Map((state.summary?.schema || []).map((c) => [c.name, c.scale]));
    items.forEach((item) => {
      const opt = document.createElement("option");
      opt.value = item;
      const sc = showScale ? schemaMap.get(item) : null;
      opt.textContent = sc && SCALE_SHORT_LABELS[sc] ? `${item} [${SCALE_SHORT_LABELS[sc]}]` : item;
      selectEl.appendChild(opt);
    });

    if (prev && items.includes(prev)) {
      selectEl.value = prev;
    } else if (preferred && items.includes(preferred)) {
      selectEl.value = preferred;
    } else if (emptyLabel === null && items.length > 0) {
      selectEl.value = items[0];
    }
  }

  function getGroupableCategoricals() {
    if (!state.summary) return [];
    const totalRows = state.summary.rows;
    const nonIdCats = state.summary.schema
      .filter((c) => c.scale !== "id" && c.type === "categorical")
      .map((c) => c.name);
    // Prefer categorical columns with 2..25 unique values (skip pure ID columns)
    const good = state.summary.schema
      .filter((c) => c.scale !== "id" && c.type === "categorical" && c.unique_n >= 2 && c.unique_n <= Math.min(25, Math.max(2, totalRows - 1)))
      .map((c) => c.name);
    return good.length > 0 ? good : nonIdCats;
  }

  function populateAllVariableSelectors() {
    if (!state.summary) return;
    const numCols = state.summary.schema
      .filter((c) => c.type === "numeric" && c.scale !== "id")
      .map((c) => c.name);
    const catCols = getGroupableCategoricals();
    const allCols = state.summary.schema
      .filter((c) => c.scale !== "id")
      .map((c) => c.name);

    const prefOutcome = numCols.includes("Week12_CRP_mgL") ? "Week12_CRP_mgL" : numCols[0];
    const prefPair1 = numCols.includes("Baseline_CRP_mgL") ? "Baseline_CRP_mgL" : numCols[0];
    const prefPair2 = numCols.includes("Week12_CRP_mgL") ? "Week12_CRP_mgL" : (numCols[1] || numCols[0]);
    const prefNumX = numCols.includes("BMI") ? "BMI" : numCols[0];
    const prefNumY = numCols.includes("HbA1c_pct") ? "HbA1c_pct" : (numCols[1] || numCols[0]);
    const prefGroup = catCols.includes("Treatment_Group") ? "Treatment_Group" : catCols[0];
    const prefCat2 = catCols.includes("Clinical_Response") ? "Clinical_Response" : (catCols[1] || catCols[0]);
    const prefHue = catCols.includes("Sex") ? "Sex" : "";
    const prefTime = numCols.includes("OS_Months") ? "OS_Months" : numCols[0];
    const prefEvent = allCols.includes("OS_Status") ? "OS_Status" : (catCols[0] || allCols[0]);

    // Split tool numeric column selector
    if ($("split-col")) fillSelect($("split-col"), numCols, { preferred: numCols.includes("MSLN") ? "MSLN" : numCols[0] });

    // Descriptive
    fillSelect($("desc-group"), catCols, { emptyLabel: "不分組（全體樣本）" });
    fillSelect($("desc-var"), allCols, { emptyLabel: "全部欄位" });

    // Parametric t-test (Welch / Student / Paired)
    fillSelect($("ttest-outcome"), numCols, { preferred: prefOutcome });
    fillSelect($("ttest-group"), catCols, { preferred: prefGroup });
    fillSelect($("ttest-pair1"), numCols, { preferred: prefPair1 });
    fillSelect($("ttest-pair2"), numCols, { preferred: prefPair2 });
    syncGroupLevels($("ttest-group"), $("ttest-g1"), $("ttest-g2"));

    // Non-parametric (Mann-Whitney / Wilcoxon / Kruskal-Wallis)
    fillSelect($("np-outcome"), numCols, { preferred: prefOutcome });
    fillSelect($("np-group"), catCols, { preferred: prefGroup });
    fillSelect($("np-pair1"), numCols, { preferred: prefPair1 });
    fillSelect($("np-pair2"), numCols, { preferred: prefPair2 });
    syncGroupLevels($("np-group"), $("np-g1"), $("np-g2"));

    // ANOVA
    fillSelect($("anova-outcome"), numCols, { preferred: prefOutcome });
    fillSelect($("anova-group"), catCols, { preferred: prefGroup });

    // Chi-square
    fillSelect($("chisq-row"), catCols, { preferred: prefGroup });
    fillSelect($("chisq-col"), catCols, { preferred: prefCat2 });

    // Pearson / Spearman
    fillSelect($("pearson-x"), numCols, { preferred: prefNumX });
    fillSelect($("pearson-y"), numCols, { preferred: prefNumY });
    const matBox = $("pearson-matrix-cols");
    matBox.innerHTML = "";
    numCols.forEach((col, i) => {
      const lbl = document.createElement("label");
      lbl.className = "checkbox-inline";
      lbl.innerHTML = `<input type="checkbox" value="${escapeHtml(col)}" ${i < 6 ? "checked" : ""} /><span>${escapeHtml(col)}</span>`;
      matBox.appendChild(lbl);
    });

    // KM Survival
    fillSelect($("km-time"), numCols, { preferred: prefTime });
    fillSelect($("km-event"), allCols, { preferred: prefEvent });
    fillSelect($("km-group"), catCols, { emptyLabel: "不分組（全體 Overall Survival）", preferred: prefGroup });

    // Cox Regression
    fillSelect($("cox-time"), numCols, { preferred: prefTime });
    fillSelect($("cox-event"), allCols, { preferred: prefEvent });
    const coxBox = $("cox-covariates");
    coxBox.innerHTML = "";
    const defaultCoxCovs = new Set(["Treatment_Group", "Age", "Baseline_CRP_mgL", "Smoking_Status"]);
    const candidateCovs = state.summary.schema.filter((c) => {
      if (c.scale === "id") return false;
      if (c.name === prefTime || c.name === prefEvent) return false;
      if (c.type === "categorical" && c.unique_n > 20) return false;
      return true;
    });
    candidateCovs.forEach((c) => {
      const lbl = document.createElement("label");
      lbl.className = "checkbox-inline";
      const checked = defaultCoxCovs.has(c.name) ? "checked" : "";
      lbl.innerHTML = `<input type="checkbox" value="${escapeHtml(c.name)}" ${checked} /><span>${escapeHtml(c.name)} <small style="color:var(--text-muted)">(${c.type === "numeric" ? "數值" : "類別"})</small></span>`;
      coxBox.appendChild(lbl);
    });

    // Plot selectors
    syncPlotVariableSelectors(prefGroup, prefOutcome, prefNumX, prefNumY, prefHue);
    updateScaleAdvisor();
  }

  function syncGroupLevels(groupEl, g1El, g2El) {
    if (!state.summary) return;
    const gCol = groupEl.value;
    const colInfo = state.summary.schema.find((c) => c.name === gCol);
    const cats = colInfo ? colInfo.categories : [];
    fillSelect(g1El, cats, { preferred: cats[0], showScale: false });
    fillSelect(g2El, cats, { preferred: cats[1] || cats[0], showScale: false });
  }

  function getColScale(colName) {
    if (!state.summary || !colName) return null;
    const found = state.summary.schema.find((c) => c.name === colName);
    return found ? found.scale : null;
  }

  let pendingScaleSwitch = null;

  const METHOD_SCALE_REQUIREMENTS = {
    desc: "連續尺度（Mean ± SD · Shapiro-Wilk）、次序尺度（Median · IQR）、名目尺度（次數與百分比）",
    ttest: "依變數須為「連續（Continuous）」；分組變數為「名目／次序（2 組）」",
    anova: "依變數須為「連續（Continuous）」；分組因子為「名目／次序（≥ 2 組）」",
    nonparam: "依變數適用「次序（Ordinal）」或非常態「連續」；分組為「名目／次序」",
    chisq: "列變數與欄變數皆須為「名目（Nominal）」或「次序（Ordinal）」",
    pearson: "Pearson 適用「連續 × 連續」；Spearman / Kendall's τ-b 適用「次序」或「連續」",
    km: "存活時間須為「連續（> 0）」；事件狀態為「二元指標」；分組為「名目／次序」",
    cox: "存活時間須為「連續（> 0）」；事件狀態為「二元指標」；共變項可為「連續／名目／次序」",
  };

  function getMethodKeyVars(method) {
    const pairs = [];
    if (method === "desc") {
      if ($("desc-group")?.value) pairs.push(["分組變數", $("desc-group").value]);
      if ($("desc-var")?.value) pairs.push(["指定變數", $("desc-var").value]);
    } else if (method === "ttest") {
      if ($("ttest-mode")?.value === "paired") {
        if ($("ttest-pair1")?.value) pairs.push(["配對變數 1", $("ttest-pair1").value]);
        if ($("ttest-pair2")?.value) pairs.push(["配對變數 2", $("ttest-pair2").value]);
      } else {
        if ($("ttest-outcome")?.value) pairs.push(["依變數", $("ttest-outcome").value]);
        if ($("ttest-group")?.value) pairs.push(["分組變數", $("ttest-group").value]);
      }
    } else if (method === "anova") {
      if ($("anova-outcome")?.value) pairs.push(["依變數", $("anova-outcome").value]);
      if ($("anova-group")?.value) pairs.push(["分組因子", $("anova-group").value]);
    } else if (method === "nonparam") {
      if ($("np-mode")?.value === "wilcoxon") {
        if ($("np-pair1")?.value) pairs.push(["配對變數 1", $("np-pair1").value]);
        if ($("np-pair2")?.value) pairs.push(["配對變數 2", $("np-pair2").value]);
      } else {
        if ($("np-outcome")?.value) pairs.push(["依變數", $("np-outcome").value]);
        if ($("np-group")?.value) pairs.push(["分組變數", $("np-group").value]);
      }
    } else if (method === "cox") {
      const covs = Array.from($("cox-covariates").querySelectorAll("input:checked")).map((i) => i.value);
      state.coxForestCovariates = covs;
      setPlotChartModeUI("cox_forest");
      $("plot-x").value = $("cox-time").value;
      $("plot-y").value = $("cox-event").value;
      if (covs.length > 0) $("plot-hue").value = covs[0];
      $("plot-km-event-val").value = $("cox-event-val").value;
    } else if (method === "chisq") {
      if ($("chisq-row")?.value) pairs.push(["列變數", $("chisq-row").value]);
      if ($("chisq-col")?.value) pairs.push(["欄變數", $("chisq-col").value]);
    } else if (method === "pearson") {
      if ($("pearson-mode")?.value === "matrix") {
        const cols = Array.from($("pearson-matrix-cols")?.querySelectorAll("input:checked") || []).map((i) => i.value);
        cols.slice(0, 4).forEach((c) => pairs.push(["矩陣變數", c]));
      } else {
        if ($("pearson-x")?.value) pairs.push(["變數 X", $("pearson-x").value]);
        if ($("pearson-y")?.value) pairs.push(["變數 Y", $("pearson-y").value]);
      }
    } else if (method === "km") {
      if ($("km-time")?.value) pairs.push(["存活時間", $("km-time").value]);
      if ($("km-event")?.value) pairs.push(["事件狀態", $("km-event").value]);
      if ($("km-group")?.value) pairs.push(["分組變數", $("km-group").value]);
    } else if (method === "cox") {
      if ($("cox-time")?.value) pairs.push(["存活時間", $("cox-time").value]);
      if ($("cox-event")?.value) pairs.push(["事件狀態", $("cox-event").value]);
      const covs = Array.from($("cox-covariates")?.querySelectorAll("input:checked") || []).map((i) => i.value);
      covs.slice(0, 4).forEach((c) => pairs.push(["共變項", c]));
    }
    return pairs;
  }

  function renderMethodScaleBar(method) {
    const reqEl = $("method-scale-req");
    const pillsEl = $("method-scale-pills");
    if (!reqEl || !pillsEl || !state.summary) return;

    reqEl.textContent = METHOD_SCALE_REQUIREMENTS[method] || "";
    pillsEl.innerHTML = "";

    const keyVars = getMethodKeyVars(method);
    if (keyVars.length === 0) {
      pillsEl.innerHTML = `<span class="muted" style="font-size:12px;">目前使用全體欄位或尚未選擇特定變數（可於下方選取變數並直接切換尺度）</span>`;
      return;
    }

    keyVars.forEach(([role, colName]) => {
      const sc = getColScale(colName) || "nominal";
      const pill = document.createElement("div");
      pill.className = "method-scale-pill";
      pill.innerHTML = `
        <span class="method-scale-pill-role">${escapeHtml(role)}</span>
        <span class="method-scale-pill-name">${escapeHtml(colName)}</span>
        <select class="type-select-sm scale-${sc}" aria-label="${escapeHtml(colName)} 測量尺度">
          <option value="continuous" ${sc === "continuous" ? "selected" : ""}>連續</option>
          <option value="ordinal" ${sc === "ordinal" ? "selected" : ""}>次序</option>
          <option value="nominal" ${sc === "nominal" ? "selected" : ""}>名目</option>
          <option value="id" ${sc === "id" ? "selected" : ""}>識別碼</option>
        </select>
      `;
      pill.querySelector("select").addEventListener("change", async (e) => {
        const newScale = e.target.value;
        try {
          const res = JSON.parse(await callPython("set_column_scale", colName, newScale));
          if (res.error) {
            showToast(res.error, "error");
            renderMethodScaleBar(method);
            return;
          }
          state.summary = res;
          state.cleanLogs.unshift(`於統計檢定調整欄位「${colName}」尺度為 ${SCALE_SHORT_LABELS[newScale] || newScale}`);
          renderDataUI();
          populateAllVariableSelectors();
          showToast(`已將「${colName}」測量尺度更新為 ${SCALE_SHORT_LABELS[newScale] || newScale}。`, "success");
        } catch (err) {
          showToast(err.message, "error");
        }
      });
      pillsEl.appendChild(pill);
    });
  }

  function updateScaleAdvisor(method = state.activeMethod) {
    renderMethodScaleBar(method);
    const bar = $("scale-advisor-bar");
    const textEl = $("scale-advisor-text");
    const btn = $("btn-scale-switch");
    if (!bar || !state.summary) return;

    pendingScaleSwitch = null;
    let msg = "";

    if (method === "ttest") {
      const mode = $("ttest-mode").value;
      if (mode === "independent") {
        const outCol = $("ttest-outcome").value;
        if (getColScale(outCol) === "ordinal") {
          msg = `依變數「${outCol}」為次序尺度（Ordinal），建議改用無母數「Mann-Whitney U 檢定」。`;
          pendingScaleSwitch = () => {
            const grp = $("ttest-group").value;
            const g1 = $("ttest-g1").value;
            const g2 = $("ttest-g2").value;
            document.querySelector('.method-btn[data-method="nonparam"]').click();
            $("np-mode").value = "mann_whitney";
            $("np-mode").dispatchEvent(new Event("change"));
            $("np-outcome").value = outCol;
            $("np-group").value = grp;
            syncGroupLevels($("np-group"), $("np-g1"), $("np-g2"));
            if (g1) $("np-g1").value = g1;
            if (g2) $("np-g2").value = g2;
            if (typeof state.scheduleAutoStatRun === "function") state.scheduleAutoStatRun("nonparam");
          };
        }
      } else {
        const p1 = $("ttest-pair1").value;
        const p2 = $("ttest-pair2").value;
        if (getColScale(p1) === "ordinal" || getColScale(p2) === "ordinal") {
          msg = `配對變數含有次序尺度（Ordinal），建議改用無母數「Wilcoxon 符號等級檢定」。`;
          pendingScaleSwitch = () => {
            document.querySelector('.method-btn[data-method="nonparam"]').click();
            $("np-mode").value = "wilcoxon";
            $("np-mode").dispatchEvent(new Event("change"));
            $("np-pair1").value = p1;
            $("np-pair2").value = p2;
            if (typeof state.scheduleAutoStatRun === "function") state.scheduleAutoStatRun("nonparam");
          };
        }
      }
    } else if (method === "anova") {
      const outCol = $("anova-outcome").value;
      if (getColScale(outCol) === "ordinal") {
        msg = `依變數「${outCol}」為次序尺度（Ordinal），建議改用無母數「Kruskal-Wallis H 檢定」。`;
        pendingScaleSwitch = () => {
          const grp = $("anova-group").value;
          document.querySelector('.method-btn[data-method="nonparam"]').click();
          $("np-mode").value = "kruskal";
          $("np-mode").dispatchEvent(new Event("change"));
          $("np-outcome").value = outCol;
          $("np-group").value = grp;
          if (typeof state.scheduleAutoStatRun === "function") state.scheduleAutoStatRun("nonparam");
        };
      }
    } else if (method === "pearson" && $("corr-method").value === "pearson") {
      const mode = $("pearson-mode").value;
      let hasOrd = false;
      if (mode === "pairwise") {
        hasOrd = getColScale($("pearson-x").value) === "ordinal" || getColScale($("pearson-y").value) === "ordinal";
      } else {
        const checkedCols = Array.from($("pearson-matrix-cols").querySelectorAll("input:checked")).map((i) => i.value);
        hasOrd = checkedCols.some((c) => getColScale(c) === "ordinal");
      }
      if (hasOrd) {
        msg = `所選變數含有次序尺度（Ordinal），建議改用「Spearman」或「Kendall's τ-b」等級相關。`;
        pendingScaleSwitch = () => {
          $("corr-method").value = "spearman";
          updateScaleAdvisor("pearson");
          if (typeof state.scheduleAutoStatRun === "function") state.scheduleAutoStatRun("pearson");
        };
      }
    }

    if (msg) {
      textEl.textContent = msg;
      bar.classList.remove("hidden");
      btn.classList.toggle("hidden", !pendingScaleSwitch);
    } else {
      bar.classList.add("hidden");
      btn.classList.add("hidden");
    }
  }

  async function loadPlottersCatalog() {
    try {
      const fn = state.pyodide.globals.get("get_plotters_catalog");
      const raw = fn();
      if (fn && typeof fn.destroy === "function") fn.destroy();
      const data = JSON.parse(typeof raw === "string" ? raw : String(raw));
      const sel = $("plot-type-select");
      sel.innerHTML = "";
      state.plotterMeta = {};

      (data.families || []).forEach((fam) => {
        const grp = document.createElement("optgroup");
        grp.label = fam.family;
        fam.items.forEach((item) => {
          state.plotterMeta[item.key] = item;
          const opt = document.createElement("option");
          opt.value = item.key;
          opt.textContent = item.label;
          grp.appendChild(opt);
        });
        sel.appendChild(grp);
      });

      // Add KM Survival & Cox Forest Plot options in Survival Analysis group
      const survGrp = document.createElement("optgroup");
      survGrp.label = "存活分析";
      const kmOpt = document.createElement("option");
      kmOpt.value = "km";
      kmOpt.textContent = "KM Survival Plot (整體存活曲線)";
      survGrp.appendChild(kmOpt);

      const coxOpt = document.createElement("option");
      coxOpt.value = "cox_forest";
      coxOpt.textContent = "Cox Forest Plot (HR 森林圖)";
      survGrp.appendChild(coxOpt);

      sel.appendChild(survGrp);
      state.plotterMeta.km = { key: "km", label: "KM Survival Plot (整體存活曲線)", level: "figure", x: "num", y: "all", hue: true };
      state.plotterMeta.cox_forest = { key: "cox_forest", label: "Cox Forest Plot (HR 森林圖)", level: "figure", x: "num", y: "all", hue: true };

      sel.value = state.activeChart;
    } catch (e) {
      console.warn("Failed to load PLOTTERS catalog:", e);
    }
  }

  function syncBarOrderAndSigUI() {
    if (!state.summary) return;
    const xCol = $("plot-x").value;
    const colInfo = state.summary.schema.find((c) => c.name === xCol);
    const cats = colInfo && colInfo.categories && colInfo.categories.length > 0 ? [...colInfo.categories] : [];

    // Preserve existing order if same set of categories
    const sameSet = cats.length === state.barOrder.length && cats.every((c) => state.barOrder.includes(c));
    if (!sameSet) {
      state.barOrder = cats;
      state.barBrackets = [];
    }

    const ul = $("bar-order-list");
    ul.innerHTML = "";
    state.barOrder.forEach((cat, idx) => {
      const li = document.createElement("li");
      li.className = "order-item";
      li.draggable = true;
      li.dataset.idx = String(idx);
      li.innerHTML = `
        <span>☰ ${escapeHtml(cat)}</span>
        <span class="order-item-actions">
          <button type="button" class="order-btn btn-ord-up" ${idx === 0 ? "disabled" : ""} title="上移">▲</button>
          <button type="button" class="order-btn btn-ord-dn" ${idx === state.barOrder.length - 1 ? "disabled" : ""} title="下移">▼</button>
        </span>
      `;
      li.querySelector(".btn-ord-up").addEventListener("click", () => {
        if (idx > 0) {
          [state.barOrder[idx - 1], state.barOrder[idx]] = [state.barOrder[idx], state.barOrder[idx - 1]];
          syncBarOrderAndSigUI();
          schedulePlotRender();
        }
      });
      li.querySelector(".btn-ord-dn").addEventListener("click", () => {
        if (idx < state.barOrder.length - 1) {
          [state.barOrder[idx + 1], state.barOrder[idx]] = [state.barOrder[idx], state.barOrder[idx + 1]];
          syncBarOrderAndSigUI();
          schedulePlotRender();
        }
      });
      li.addEventListener("dragstart", (e) => {
        e.dataTransfer.setData("text/plain", String(idx));
        li.classList.add("dragging");
      });
      li.addEventListener("dragend", () => li.classList.remove("dragging"));
      li.addEventListener("dragover", (e) => e.preventDefault());
      li.addEventListener("drop", (e) => {
        e.preventDefault();
        const fromIdx = parseInt(e.dataTransfer.getData("text/plain"), 10);
        if (!Number.isNaN(fromIdx) && fromIdx !== idx) {
          const [moved] = state.barOrder.splice(fromIdx, 1);
          state.barOrder.splice(idx, 0, moved);
          syncBarOrderAndSigUI();
          schedulePlotRender();
        }
      });
      ul.appendChild(li);
    });

    // Populate Significance Bracket group selectors
    fillSelect($("sig-group-a"), state.barOrder, { preferred: state.barOrder[0] });
    fillSelect($("sig-group-b"), state.barOrder, { preferred: state.barOrder[1] || state.barOrder[0] });
    renderSigBracketsList();
  }

  function renderSigBracketsList() {
    const ul = $("sig-list");
    ul.innerHTML = "";
    state.barBrackets.forEach((br, idx) => {
      const li = document.createElement("li");
      li.className = "sig-item";
      li.innerHTML = `
        <span>${escapeHtml(br.a)} vs ${escapeHtml(br.b)} : <strong>${escapeHtml(br.symbol)}</strong></span>
        <button type="button" class="sig-del-btn" title="移除">×</button>
      `;
      li.querySelector(".sig-del-btn").addEventListener("click", () => {
        state.barBrackets.splice(idx, 1);
        renderSigBracketsList();
        schedulePlotRender();
      });
      ul.appendChild(li);
    });
  }

  function updatePlotCaption() {
    const capEl = $("plot-caption");
    const chart = state.activeChart;
    if (chart === "barplot") {
      const est = $("bar-estimator").value === "median" ? "中位數 (median)" : "平均值 (mean)";
      const ebMap = {
        ci95: "95% CI（預設誤差線為 95% CI，非 SEM）",
        se: "SEM（標準誤，已由預設 95% CI 切換）",
        sd: "SD（標準差，已由預設 95% CI 切換）",
        none: "無誤差線",
      };
      const ebTxt = ebMap[$("bar-errorbar").value] || "95% CI（非 SEM）";
      const xCol = $("plot-x").value;
      const yCol = $("plot-y").value;
      const sigTxt = state.barBrackets.length > 0 ? ` 顯著性標示：${state.barBrackets.map((b) => `${b.a} vs. ${b.b} (${b.symbol})`).join("；")}。` : "";
      capEl.innerHTML = `<strong>圖說 (Caption)：</strong>依 ${escapeHtml(xCol)} 比較 ${escapeHtml(yCol)} 之 <strong>${est}</strong>，誤差線代表 <strong>${ebTxt}</strong>。${escapeHtml(sigTxt)}`;
      capEl.classList.remove("hidden");
    } else {
      capEl.classList.add("hidden");
    }
  }

  function syncPlotVariableSelectors(prefGroup, prefOutcome, prefNumX, prefNumY, prefHue) {
    if (!state.summary) return;
    const numCols = state.summary.schema.filter((c) => c.type === "numeric" && c.scale !== "id").map((c) => c.name);
    const catCols = getGroupableCategoricals();
    const allCols = state.summary.schema.filter((c) => c.scale !== "id").map((c) => c.name);
    const meta = state.plotterMeta[state.activeChart] || { x: "cat", y: "num", hue: true };

    const hideXY = meta.x === "none" && meta.y === "none";
    $("plot-auto-vars-hint").classList.toggle("hidden", !hideXY);
    $("plot-x-wrap").classList.toggle("hidden", meta.x === "none");
    $("plot-y-wrap").classList.toggle("hidden", meta.y === "none");
    $("plot-hue-wrap").classList.toggle("hidden", !meta.hue);

    if (state.activeChart === "km" || state.activeChart === "cox_forest") {
      $("plot-x-label").textContent = "存活時間（Time）";
      $("plot-y-label").textContent = "事件狀態（Event）";
      if (state.activeChart === "cox_forest") {
        $("plot-hue-label").textContent = "共變項（Cox Covariate）";
        fillSelect($("plot-x"), numCols, { preferred: numCols.includes("OS_Months") ? "OS_Months" : numCols[0] });
        fillSelect($("plot-y"), allCols, { preferred: allCols.includes("OS_Status") ? "OS_Status" : (catCols[0] || allCols[0]) });
        fillSelect($("plot-hue"), allCols, { preferred: catCols[0] || numCols[0] });
      } else {
        $("plot-hue-label").textContent = "分組曲線（選填）";
        fillSelect($("plot-x"), numCols, { preferred: numCols.includes("OS_Months") ? "OS_Months" : numCols[0] });
        fillSelect($("plot-y"), allCols, { preferred: allCols.includes("OS_Status") ? "OS_Status" : (catCols[0] || allCols[0]) });
        fillSelect($("plot-hue"), catCols, { emptyLabel: "不分組（全體 OS）", preferred: prefGroup || (catCols.includes("Treatment_Group") ? "Treatment_Group" : "") });
      }
      return;
    }

    if (meta.x === "num") {
      $("plot-x-label").textContent = "X 軸（數值）";
      fillSelect($("plot-x"), numCols, { preferred: prefNumX || (numCols.includes("BMI") ? "BMI" : numCols[0]) });
    } else if (meta.x === "cat") {
      $("plot-x-label").textContent = "X 軸（類別）";
      fillSelect($("plot-x"), catCols, { preferred: prefGroup || (catCols.includes("Treatment_Group") ? "Treatment_Group" : catCols[0]) });
    }

    if (meta.y === "num") {
      $("plot-y-label").textContent = "Y 軸（數值）";
      fillSelect($("plot-y"), numCols, { preferred: prefNumY || prefOutcome || (numCols.includes("Week12_CRP_mgL") ? "Week12_CRP_mgL" : (numCols[1] || numCols[0])) });
    } else if (meta.y === "opt") {
      $("plot-y-label").textContent = "Y 軸（選填數值）";
      fillSelect($("plot-y"), numCols, { emptyLabel: "不指定（單變數分布）" });
    }

    if (meta.hue) {
      $("plot-hue-label").textContent = "第二分組配色 Hue（選填）";
      fillSelect($("plot-hue"), catCols, { emptyLabel: "不分組配色", preferred: prefHue || "" });
    }

    if (state.activeChart === "barplot") {
      syncBarOrderAndSigUI();
    }
    updatePlotCaption();
  }

  // ==================== Tab 2: Statistical Analysis Renderers ====================
  function makeSigBadge(p, stars) {
    if (p === null || p === undefined) return `<span class="sig-badge sig-no">NA</span>`;
    const isSig = p < 0.05;
    return `<span class="sig-badge ${isSig ? "sig-yes" : "sig-no"}">${stars || (isSig ? "*" : "ns")}</span>`;
  }

  function makeApaCard(apaText) {
    const id = `apa-${Date.now()}`;
    return `
      <div class="apa-callout">
        <div>
          <div class="apa-title">統計摘要（APA 投稿參考格式）</div>
          <div id="${id}" class="apa-text">${escapeHtml(apaText)}</div>
        </div>
        <button class="btn btn-secondary btn-sm btn-copy-apa" data-target="${id}">複製摘要</button>
      </div>
    `;
  }

  function wireCopyButtons(container) {
    container.querySelectorAll(".btn-copy-apa").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const txt = $(btn.dataset.target)?.textContent || "";
        try {
          await navigator.clipboard.writeText(txt);
          showToast("已複製 APA 統計摘要至剪貼簿！", "success");
        } catch (_e) {
          showToast("瀏覽器不允許自動複製，請手動選取文字。", "warn");
        }
      });
    });
  }

  function renderDescriptiveResult(res) {
    const out = $("stats-results");
    let html = "";

    if (res.numeric_rows && res.numeric_rows.length > 0) {
      const hasGrp = Boolean(res.group_col);
      html += `
        <div class="card">
          <div class="card-header">
            <div>
              <h2>數值變數描述統計${hasGrp ? `（依 ${escapeHtml(res.group_col)} 分組）` : ""}</h2>
              <p class="card-subtitle">標準差 (SD) 採用樣本自由度 n − 1；95% CI 採用 Student's t 分佈；偏態與峰態採無偏估計（與 SPSS / R 一致）</p>
            </div>
          </div>
          <div class="table-scroll">
            <table class="pub-table">
              <thead>
                <tr>
                  <th>變數</th>
                  ${hasGrp ? `<th>分組</th>` : ""}
                  <th class="num-col">N</th>
                  <th class="num-col">缺失</th>
                  <th class="num-col">Mean ± SD</th>
                  <th class="num-col">SE</th>
                  <th class="num-col">95% CI</th>
                  <th class="num-col">Median [Q1, Q3]</th>
                  <th class="num-col">IQR</th>
                  <th class="num-col">Min – Max</th>
                  <th class="num-col">Skew</th>
                  <th class="num-col">Kurt</th>
                  <th class="num-col">Shapiro-Wilk p</th>
                </tr>
              </thead>
              <tbody>
                ${res.numeric_rows.map((r) => `
                  <tr class="${r.group === "All (總計)" ? "row-total" : ""}">
                    <td><strong>${escapeHtml(r.variable)}</strong></td>
                    ${hasGrp ? `<td>${escapeHtml(r.group)}</td>` : ""}
                    <td class="num-col">${r.n}</td>
                    <td class="num-col">${r.missing}</td>
                    <td class="num-col">${r.mean !== null ? `${fmtNum(r.mean, 3)} ± ${fmtNum(r.sd, 3)}` : "—"}</td>
                    <td class="num-col">${fmtNum(r.se, 3)}</td>
                    <td class="num-col">${r.ci95_low !== null ? `[${fmtNum(r.ci95_low, 2)}, ${fmtNum(r.ci95_high, 2)}]` : "—"}</td>
                    <td class="num-col">${r.median !== null ? `${fmtNum(r.median, 2)} [${fmtNum(r.q1, 2)}, ${fmtNum(r.q3, 2)}]` : "—"}</td>
                    <td class="num-col">${fmtNum(r.iqr, 2)}</td>
                    <td class="num-col">${r.min !== null ? `${fmtNum(r.min, 2)} – ${fmtNum(r.max, 2)}` : "—"}</td>
                    <td class="num-col">${fmtNum(r.skew, 2)}</td>
                    <td class="num-col">${fmtNum(r.kurt, 2)}</td>
                    <td class="num-col">${r.shapiro_p !== null && r.shapiro_p !== undefined ? `${r.shapiro_p < 0.001 ? "< 0.001" : fmtNum(r.shapiro_p, 3)} ${r.shapiro_p < 0.05 ? '<span class="sig-badge sig-no">非常態</span>' : '<span class="sig-badge sig-yes">常態</span>'}` : "—"}</td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        </div>
      `;
    }

    if (res.categorical_tables && res.categorical_tables.length > 0) {
      html += `
        <div class="card">
          <div class="card-header">
            <div>
              <h2>類別變數頻次分佈</h2>
              <p class="card-subtitle">顯示各類別次數、有效百分比（排除缺失值）與總百分比</p>
            </div>
          </div>
          <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px;">
            ${res.categorical_tables.map((ct) => `
              <div>
                <div style="font-weight:700; margin-bottom:6px; font-size:13px;">
                  ${escapeHtml(ct.variable)}
                  <span style="font-weight:400; color:var(--text-muted); font-size:12px;">（有效 n = ${ct.valid_n}，缺失 = ${ct.missing}）</span>
                </div>
                <table class="pub-table">
                  <thead>
                    <tr>
                      <th>類別</th>
                      <th class="num-col">次數 (n)</th>
                      <th class="num-col">有效 %</th>
                      <th class="num-col">總 %</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${ct.levels.map((lv) => `
                      <tr>
                        <td>${escapeHtml(lv.level)}</td>
                        <td class="num-col">${lv.count}</td>
                        <td class="num-col">${lv.valid_pct.toFixed(1)}%</td>
                        <td class="num-col">${lv.total_pct.toFixed(1)}%</td>
                      </tr>
                    `).join("")}
                  </tbody>
                </table>
              </div>
            `).join("")}
          </div>
        </div>
      `;
    }

    out.innerHTML = html || `<div class="card result-placeholder">查無符合條件的欄位。</div>`;
  }

  function renderWelchTtestResult(res) {
    const out = $("stats-results");
    const levWarn = res.levene_p < 0.05;
    out.innerHTML = `
      ${makeApaCard(res.apa)}

      <div class="stat-kpi-strip">
        <div class="stat-kpi">
          <div class="stat-kpi-label">Welch t 統計量</div>
          <div class="stat-kpi-val">${fmtNum(res.t_stat, 4)}</div>
          <div class="stat-kpi-sub">df = ${fmtNum(res.df, 2)}（Welch-Satterthwaite）</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">p 值</div>
          <div class="stat-kpi-val">${escapeHtml(res.p_formatted)} ${makeSigBadge(res.p_value, res.stars)}</div>
          <div class="stat-kpi-sub">精確 p = ${res.p_value < 0.0001 ? res.p_value.toExponential(3) : fmtNum(res.p_value, 6)}</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">平均數差（G1 − G2）</div>
          <div class="stat-kpi-val">${fmtNum(res.mean_diff, 4)}</div>
          <div class="stat-kpi-sub">95% CI [${fmtNum(res.ci95_low, 3)}, ${fmtNum(res.ci95_high, 3)}]</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">效果量 (Effect Size)</div>
          <div class="stat-kpi-val">${fmtNum(res.hedges_g, 3)}</div>
          <div class="stat-kpi-sub">Hedges' g（Cohen's d = ${fmtNum(res.cohens_d, 3)}）</div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2>各組摘要與檢定表（${escapeHtml(res.outcome_col)} by ${escapeHtml(res.group_col)}）</h2>
            <p class="card-subtitle">Welch's t-test 不假設兩組變異數相等，結果與 R <code>t.test(..., var.equal=FALSE)</code> 與 SPSS「不假設等變異數」完全一致</p>
          </div>
        </div>
        <div class="table-scroll">
          <table class="pub-table">
            <thead>
              <tr>
                <th>組別</th>
                <th class="num-col">N</th>
                <th class="num-col">Mean</th>
                <th class="num-col">SD</th>
                <th class="num-col">SE</th>
                <th class="num-col">95% CI</th>
              </tr>
            </thead>
            <tbody>
              ${res.groups.map((g) => `
                <tr>
                  <td><strong>${escapeHtml(g.name)}</strong></td>
                  <td class="num-col">${g.n}</td>
                  <td class="num-col">${fmtNum(g.mean, 4)}</td>
                  <td class="num-col">${fmtNum(g.sd, 4)}</td>
                  <td class="num-col">${fmtNum(g.se, 4)}</td>
                  <td class="num-col">[${fmtNum(g.ci95_low, 3)}, ${fmtNum(g.ci95_high, 3)}]</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </div>

      <div class="assumption-box ${levWarn ? "warn" : "info"}">
        <strong>變異數同質性參考（Levene / Brown-Forsythe 檢定）：</strong>
        <span>F = ${fmtNum(res.levene_stat, 4)}, p = ${res.levene_p < 0.0001 ? "< 0.0001" : fmtNum(res.levene_p, 4)}。${
          levWarn ? "兩組變異數呈顯著異質，採用 Welch t-test 特別合適。" : "兩組變異數未見顯著異質，Welch t-test 仍為推薦之穩健檢定。"
        }</span>
      </div>
    `;
    wireCopyButtons(out);
  }

  function renderAnovaResult(res) {
    const out = $("stats-results");
    const levWarn = res.levene_p < 0.05;
    let tukeyHtml = "";
    if (res.tukey_hsd && res.tukey_hsd.length > 0) {
      tukeyHtml = `
        <div class="card">
          <div class="card-header">
            <div>
              <h2>事後多重比較（Tukey HSD）</h2>
              <p class="card-subtitle">控制家族型 I 錯誤率（FWER = 0.05），計算邏輯與 R <code>TukeyHSD()</code> 一致</p>
            </div>
          </div>
          <div class="table-scroll">
            <table class="pub-table">
              <thead>
                <tr>
                  <th>比較組別（G1 vs. G2）</th>
                  <th class="num-col">Mean Diff (G1 − G2)</th>
                  <th class="num-col">95% CI Lower</th>
                  <th class="num-col">95% CI Upper</th>
                  <th class="num-col">Adjusted p</th>
                  <th class="num-col">顯著性</th>
                </tr>
              </thead>
              <tbody>
                ${res.tukey_hsd.map((r) => `
                  <tr>
                    <td><strong>${escapeHtml(r.group1)}</strong> vs. <strong>${escapeHtml(r.group2)}</strong></td>
                    <td class="num-col">${fmtNum(r.mean_diff, 4)}</td>
                    <td class="num-col">${fmtNum(r.ci95_low, 4)}</td>
                    <td class="num-col">${fmtNum(r.ci95_high, 4)}</td>
                    <td class="num-col">${escapeHtml(r.p_formatted)}</td>
                    <td class="num-col">${makeSigBadge(r.p_adj, r.stars)}</td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        </div>
      `;
    }

    const welchNote = res.welch_anova
      ? `；若欲放寬等變異數假設，Welch's One-way ANOVA 結果為 F(${fmtNum(res.welch_anova.df1, 0)}, ${fmtNum(res.welch_anova.df2, 2)}) = ${fmtNum(res.welch_anova.f, 4)}, p = ${res.welch_anova.p_formatted}。`
      : "。";

    out.innerHTML = `
      ${makeApaCard(res.apa)}

      <div class="stat-kpi-strip">
        <div class="stat-kpi">
          <div class="stat-kpi-label">F 統計量</div>
          <div class="stat-kpi-val">${fmtNum(res.f_stat, 4)}</div>
          <div class="stat-kpi-sub">df = (${res.anova_table[0].df}, ${res.anova_table[1].df}), N = ${res.N}</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">p 值</div>
          <div class="stat-kpi-val">${escapeHtml(res.p_formatted)} ${makeSigBadge(res.p_value, res.stars)}</div>
          <div class="stat-kpi-sub">精確 p = ${res.p_value < 0.0001 ? res.p_value.toExponential(3) : fmtNum(res.p_value, 6)}</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">Eta-squared (η²)</div>
          <div class="stat-kpi-val">${fmtNum(res.eta_sq, 4)}</div>
          <div class="stat-kpi-sub">解釋變異比例（${(res.eta_sq * 100).toFixed(1)}%）</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">Omega-squared (ω²)</div>
          <div class="stat-kpi-val">${fmtNum(res.omega_sq, 4)}</div>
          <div class="stat-kpi-sub">無偏母體效果量估計</div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2>One-way ANOVA 變異數分析表</h2>
            <p class="card-subtitle">依變數：${escapeHtml(res.outcome_col)} · 分組因子：${escapeHtml(res.group_col)}（${res.k} 組）</p>
          </div>
        </div>
        <div class="table-scroll">
          <table class="pub-table">
            <thead>
              <tr>
                <th>變異來源 (Source)</th>
                <th class="num-col">平方和 (SS)</th>
                <th class="num-col">自由度 (df)</th>
                <th class="num-col">均方 (MS)</th>
                <th class="num-col">F 值</th>
                <th class="num-col">p 值</th>
              </tr>
            </thead>
            <tbody>
              ${res.anova_table.map((row, idx) => `
                <tr class="${idx === 2 ? "row-total" : ""}">
                  <td>${escapeHtml(row.source)}</td>
                  <td class="num-col">${fmtNum(row.ss, 4)}</td>
                  <td class="num-col">${row.df}</td>
                  <td class="num-col">${fmtNum(row.ms, 4)}</td>
                  <td class="num-col">${fmtNum(row.f, 4)}</td>
                  <td class="num-col">${escapeHtml(row.p_formatted)}</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div><h2>各組描述統計摘要</h2></div>
        </div>
        <div class="table-scroll">
          <table class="pub-table">
            <thead>
              <tr>
                <th>組別</th>
                <th class="num-col">N</th>
                <th class="num-col">Mean</th>
                <th class="num-col">SD</th>
                <th class="num-col">SE</th>
                <th class="num-col">95% CI</th>
              </tr>
            </thead>
            <tbody>
              ${res.groups.map((g) => `
                <tr>
                  <td><strong>${escapeHtml(g.name)}</strong></td>
                  <td class="num-col">${g.n}</td>
                  <td class="num-col">${fmtNum(g.mean, 4)}</td>
                  <td class="num-col">${fmtNum(g.sd, 4)}</td>
                  <td class="num-col">${fmtNum(g.se, 4)}</td>
                  <td class="num-col">[${fmtNum(g.ci95_low, 3)}, ${fmtNum(g.ci95_high, 3)}]</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </div>

      ${tukeyHtml}

      <div class="assumption-box ${levWarn ? "warn" : "info"}">
        <strong>變異數同質性檢定（Levene / Brown-Forsythe）：</strong>
        <span>F = ${fmtNum(res.levene_stat, 4)}, p = ${res.levene_p < 0.0001 ? "< 0.0001" : fmtNum(res.levene_p, 4)}${
          levWarn ? "（達顯著，顯示各組變異數可能不齊一）" : "（未達顯著，符合變異數同質性假設）"
        }${welchNote}</span>
      </div>
    `;
    wireCopyButtons(out);
  }

  function renderChiSquareResult(res) {
    const out = $("stats-results");
    const extra2x2 = res.is_2x2
      ? `
        <div class="card">
          <div class="card-header">
            <div>
              <h2>2×2 列聯表補充檢定對照</h2>
              <p class="card-subtitle">同步提供 Pearson χ²（SPSS / Prism 預設）、Yates 連續性校正（R 預設）與 Fisher 精確檢定</p>
            </div>
          </div>
          <div class="table-scroll">
            <table class="pub-table">
              <thead>
                <tr>
                  <th>檢定方法</th>
                  <th class="num-col">統計量 / OR</th>
                  <th class="num-col">df</th>
                  <th class="num-col">雙尾 p 值</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Pearson Chi-Square</td>
                  <td class="num-col">χ² = ${fmtNum(res.pearson_chi2, 4)}</td>
                  <td class="num-col">1</td>
                  <td class="num-col">${res.pearson_p < 0.0001 ? "< 0.0001" : fmtNum(res.pearson_p, 4)}</td>
                </tr>
                <tr>
                  <td>Yates' Continuity Correction</td>
                  <td class="num-col">χ² = ${fmtNum(res.yates_chi2, 4)}</td>
                  <td class="num-col">1</td>
                  <td class="num-col">${res.yates_p < 0.0001 ? "< 0.0001" : fmtNum(res.yates_p, 4)}</td>
                </tr>
                <tr>
                  <td>Fisher's Exact Test（雙尾）</td>
                  <td class="num-col">OR = ${fmtNum(res.fisher_or, 4)}</td>
                  <td class="num-col">—</td>
                  <td class="num-col">${res.fisher_p < 0.0001 ? "< 0.0001" : fmtNum(res.fisher_p, 4)}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      `
      : "";

    out.innerHTML = `
      ${makeApaCard(res.apa)}

      <div class="stat-kpi-strip">
        <div class="stat-kpi">
          <div class="stat-kpi-label">${escapeHtml(res.primary_label)}</div>
          <div class="stat-kpi-val">${fmtNum(res.primary_chi2, 4)}</div>
          <div class="stat-kpi-sub">df = ${res.dof}, N = ${res.N}</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">p 值</div>
          <div class="stat-kpi-val">${escapeHtml(res.primary_p_formatted)} ${makeSigBadge(res.primary_p, res.stars)}</div>
          <div class="stat-kpi-sub">精確 p = ${res.primary_p < 0.0001 ? res.primary_p.toExponential(3) : fmtNum(res.primary_p, 6)}</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">Cramér's V${res.is_2x2 ? " (|φ|)" : ""}</div>
          <div class="stat-kpi-val">${fmtNum(res.cramers_v, 4)}</div>
          <div class="stat-kpi-sub">關聯強度效果量（0 – 1）</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">最小期望次數</div>
          <div class="stat-kpi-val">${fmtNum(res.min_expected, 2)}</div>
          <div class="stat-kpi-sub">期望 &lt; 5 之細格：${res.cells_lt5}/${res.total_cells} (${res.pct_lt5}%)</div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2>交叉列聯表（${escapeHtml(res.row_col)} × ${escapeHtml(res.col_col)}）</h2>
            <p class="card-subtitle">各細格顯示：觀測次數（列百分比%）/ 下方小字為期望次數 Exp</p>
          </div>
        </div>
        <div class="table-scroll">
          <table class="pub-table">
            <thead>
              <tr>
                <th>${escapeHtml(res.row_col)} \ ${escapeHtml(res.col_col)}</th>
                ${res.col_labels.map((cl) => `<th class="num-col">${escapeHtml(cl)}</th>`).join("")}
                <th class="num-col">列總計</th>
              </tr>
            </thead>
            <tbody>
              ${res.table_rows.map((row) => `
                <tr>
                  <td><strong>${escapeHtml(row.label)}</strong></td>
                  ${row.cells.map((cell) => `
                    <td class="num-col">
                      <strong>${cell.observed}</strong> <span style="color:var(--text-muted)">(${cell.row_pct}%)</span><br/>
                      <span style="font-size:11px; color:var(--text-muted)">Exp: ${cell.expected}</span>
                    </td>
                  `).join("")}
                  <td class="num-col"><strong>${row.total}</strong> <span style="color:var(--text-muted)">(${row.total_pct}%)</span></td>
                </tr>
              `).join("")}
              <tr class="row-total">
                <td>欄總計 (Total)</td>
                ${res.col_totals.map((ct) => `<td class="num-col">${ct} (${((ct / res.N) * 100).toFixed(1)}%)</td>`).join("")}
                <td class="num-col">${res.N} (100%)</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      ${extra2x2}

      <div class="assumption-box ${res.assumption_warn ? "warn" : "info"}">
        <strong>Cochran 檢定條件檢查：</strong>
        <span>${res.cells_lt5} 個細格（${res.pct_lt5}%）期望次數小於 5，最小期望次數為 ${fmtNum(res.min_expected, 2)}。${
          res.assumption_warn
            ? "超過 20% 細格期望次數小於 5（或有細格 < 1），卡方近似可能偏誤，建議改以 Fisher 精確檢定或合併類別。"
            : "符合卡方大樣本近似假設（期望次數 < 5 之細格比例 ≤ 20%）。"
        }</span>
      </div>
    `;
    wireCopyButtons(out);
  }

  function renderPairedTtestResult(res) {
    const out = $("stats-results");
    const swWarn = res.shapiro_p !== null && res.shapiro_p < 0.05;
    out.innerHTML = `
      ${makeApaCard(res.apa)}
      <div class="stat-kpi-strip">
        <div class="stat-kpi">
          <div class="stat-kpi-label">Paired t 統計量</div>
          <div class="stat-kpi-val">${fmtNum(res.t_stat, 4)}</div>
          <div class="stat-kpi-sub">df = ${res.df}（有效配對 n = ${res.n}）</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">p 值</div>
          <div class="stat-kpi-val">${escapeHtml(res.p_formatted)} ${makeSigBadge(res.p_value, res.stars)}</div>
          <div class="stat-kpi-sub">精確 p = ${res.p_value < 0.0001 ? res.p_value.toExponential(3) : fmtNum(res.p_value, 6)}</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">配對平均差 (${escapeHtml(res.col1)} − ${escapeHtml(res.col2)})</div>
          <div class="stat-kpi-val">${fmtNum(res.mean_diff, 4)}</div>
          <div class="stat-kpi-sub">95% CI [${fmtNum(res.ci95_low, 3)}, ${fmtNum(res.ci95_high, 3)}]</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">Cohen's dz</div>
          <div class="stat-kpi-val">${fmtNum(res.cohens_dz, 3)}</div>
          <div class="stat-kpi-sub">SD of Diff = ${fmtNum(res.sd_diff, 3)}</div>
        </div>
      </div>
      <div class="card">
        <div class="card-header"><div><h2>配對樣本摘要表</h2></div></div>
        <div class="table-scroll">
          <table class="pub-table">
            <thead><tr><th>變數</th><th class="num-col">N</th><th class="num-col">Mean</th><th class="num-col">SD</th><th class="num-col">SE</th></tr></thead>
            <tbody>
              ${res.groups.map((g) => `
                <tr><td><strong>${escapeHtml(g.name)}</strong></td><td class="num-col">${g.n}</td><td class="num-col">${fmtNum(g.mean, 4)}</td><td class="num-col">${fmtNum(g.sd, 4)}</td><td class="num-col">${fmtNum(g.se, 4)}</td></tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </div>
      ${res.shapiro_p !== null ? `<div class="assumption-box ${swWarn ? "warn" : "info"}"><strong>差值常態性檢查（Shapiro-Wilk）：</strong><span>W = ${fmtNum(res.shapiro_w, 4)}, p = ${res.shapiro_p < 0.0001 ? "< 0.0001" : fmtNum(res.shapiro_p, 4)}。${swWarn ? "配對差值顯著偏離常態分佈，建議改用無母數 Wilcoxon Signed-Rank 檢定。" : "符合配對差值常態假設。"}</span></div>` : ""}
    `;
    wireCopyButtons(out);
  }

  function renderMannWhitneyResult(res) {
    const out = $("stats-results");
    out.innerHTML = `
      ${makeApaCard(res.apa)}
      <div class="stat-kpi-strip">
        <div class="stat-kpi">
          <div class="stat-kpi-label">Mann-Whitney U</div>
          <div class="stat-kpi-val">${fmtNum(res.u_stat, 1)}</div>
          <div class="stat-kpi-sub">Z = ${fmtNum(res.z_stat, 4)}（含相同等級校正）</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">p 值</div>
          <div class="stat-kpi-val">${escapeHtml(res.p_formatted)} ${makeSigBadge(res.p_value, res.stars)}</div>
          <div class="stat-kpi-sub">精確 p = ${res.p_value < 0.0001 ? res.p_value.toExponential(3) : fmtNum(res.p_value, 6)}</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">效果量 r = |Z|/√N</div>
          <div class="stat-kpi-val">${fmtNum(res.effect_r, 3)}</div>
          <div class="stat-kpi-sub">Rank-biserial r = ${fmtNum(res.rank_biserial, 3)}</div>
        </div>
      </div>
      <div class="card">
        <div class="card-header"><div><h2>無母數兩組摘要表（${escapeHtml(res.outcome_col)} by ${escapeHtml(res.group_col)}）</h2></div></div>
        <div class="table-scroll">
          <table class="pub-table">
            <thead><tr><th>組別</th><th class="num-col">N</th><th class="num-col">Median</th><th class="num-col">[Q1, Q3]</th><th class="num-col">IQR</th><th class="num-col">Mean Rank</th></tr></thead>
            <tbody>
              ${res.groups.map((g) => `
                <tr><td><strong>${escapeHtml(g.name)}</strong></td><td class="num-col">${g.n}</td><td class="num-col">${fmtNum(g.median, 3)}</td><td class="num-col">[${fmtNum(g.q1, 3)}, ${fmtNum(g.q3, 3)}]</td><td class="num-col">${fmtNum(g.iqr, 3)}</td><td class="num-col">${fmtNum(g.mean_rank, 2)}</td></tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </div>
    `;
    wireCopyButtons(out);
  }

  function renderWilcoxonResult(res) {
    const out = $("stats-results");
    out.innerHTML = `
      ${makeApaCard(res.apa)}
      <div class="stat-kpi-strip">
        <div class="stat-kpi">
          <div class="stat-kpi-label">Wilcoxon W</div>
          <div class="stat-kpi-val">${fmtNum(res.w_stat, 1)}</div>
          <div class="stat-kpi-sub">Z = ${fmtNum(res.z_stat, 4)}（非零配對 = ${res.n_nonzero}/${res.n}）</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">p 值</div>
          <div class="stat-kpi-val">${escapeHtml(res.p_formatted)} ${makeSigBadge(res.p_value, res.stars)}</div>
          <div class="stat-kpi-sub">精確 p = ${res.p_value < 0.0001 ? res.p_value.toExponential(3) : fmtNum(res.p_value, 6)}</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">差值中位數</div>
          <div class="stat-kpi-val">${fmtNum(res.med_diff, 3)}</div>
          <div class="stat-kpi-sub">效果量 r = ${fmtNum(res.effect_r, 3)}</div>
        </div>
      </div>
      <div class="card">
        <div class="card-header"><div><h2>配對無母數摘要表</h2></div></div>
        <div class="table-scroll">
          <table class="pub-table">
            <thead><tr><th>變數</th><th class="num-col">N</th><th class="num-col">Median</th><th class="num-col">[Q1, Q3]</th><th class="num-col">IQR</th></tr></thead>
            <tbody>
              ${res.groups.map((g) => `
                <tr><td><strong>${escapeHtml(g.name)}</strong></td><td class="num-col">${g.n}</td><td class="num-col">${fmtNum(g.median, 3)}</td><td class="num-col">[${fmtNum(g.q1, 3)}, ${fmtNum(g.q3, 3)}]</td><td class="num-col">${fmtNum(g.iqr, 3)}</td></tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </div>
    `;
    wireCopyButtons(out);
  }

  function renderKruskalResult(res) {
    const out = $("stats-results");
    const dunnHtml = (res.dunn_posthoc && res.dunn_posthoc.length > 0) ? `
      <div class="card">
        <div class="card-header"><div><h2>Dunn's 事後兩兩比較（Bonferroni 校正）</h2></div></div>
        <div class="table-scroll">
          <table class="pub-table">
            <thead><tr><th>比較組別</th><th class="num-col">Mean Rank Diff</th><th class="num-col">Z</th><th class="num-col">Raw p</th><th class="num-col">Bonferroni p</th><th class="num-col">顯著性</th></tr></thead>
            <tbody>
              ${res.dunn_posthoc.map((r) => `
                <tr>
                  <td><strong>${escapeHtml(r.group1)}</strong> vs. <strong>${escapeHtml(r.group2)}</strong></td>
                  <td class="num-col">${fmtNum(r.rank_diff, 2)}</td>
                  <td class="num-col">${fmtNum(r.z_stat, 3)}</td>
                  <td class="num-col">${r.p_raw < 0.0001 ? "< 0.0001" : fmtNum(r.p_raw, 4)}</td>
                  <td class="num-col">${escapeHtml(r.p_formatted)}</td>
                  <td class="num-col">${makeSigBadge(r.p_adj, r.stars)}</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </div>
    ` : "";

    out.innerHTML = `
      ${makeApaCard(res.apa)}
      <div class="stat-kpi-strip">
        <div class="stat-kpi">
          <div class="stat-kpi-label">Kruskal-Wallis H</div>
          <div class="stat-kpi-val">${fmtNum(res.h_stat, 4)}</div>
          <div class="stat-kpi-sub">df = ${res.df}, N = ${res.N}（${res.k} 組）</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">p 值</div>
          <div class="stat-kpi-val">${escapeHtml(res.p_formatted)} ${makeSigBadge(res.p_value, res.stars)}</div>
          <div class="stat-kpi-sub">精確 p = ${res.p_value < 0.0001 ? res.p_value.toExponential(3) : fmtNum(res.p_value, 6)}</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">Epsilon-squared (ε²)</div>
          <div class="stat-kpi-val">${fmtNum(res.epsilon_sq, 4)}</div>
          <div class="stat-kpi-sub">無母數效果量</div>
        </div>
      </div>
      <div class="card">
        <div class="card-header"><div><h2>各組無母數摘要（${escapeHtml(res.outcome_col)} by ${escapeHtml(res.group_col)}）</h2></div></div>
        <div class="table-scroll">
          <table class="pub-table">
            <thead><tr><th>組別</th><th class="num-col">N</th><th class="num-col">Median</th><th class="num-col">[Q1, Q3]</th><th class="num-col">IQR</th><th class="num-col">Mean Rank</th></tr></thead>
            <tbody>
              ${res.groups.map((g) => `
                <tr><td><strong>${escapeHtml(g.name)}</strong></td><td class="num-col">${g.n}</td><td class="num-col">${fmtNum(g.median, 3)}</td><td class="num-col">[${fmtNum(g.q1, 3)}, ${fmtNum(g.q3, 3)}]</td><td class="num-col">${fmtNum(g.iqr, 3)}</td><td class="num-col">${fmtNum(g.mean_rank, 2)}</td></tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </div>
      ${dunnHtml}
    `;
    wireCopyButtons(out);
  }

  function renderKmSurvivalResult(res) {
    const out = $("stats-results");
    const lr = res.logrank;
    const lrStrip = lr ? `
      <div class="stat-kpi">
        <div class="stat-kpi-label">Log-Rank χ²</div>
        <div class="stat-kpi-val">${fmtNum(lr.chi2, 4)}</div>
        <div class="stat-kpi-sub">df = ${lr.df}, N = ${res.N}, Events = ${res.total_events}</div>
      </div>
      <div class="stat-kpi">
        <div class="stat-kpi-label">Log-Rank p 值</div>
        <div class="stat-kpi-val">${escapeHtml(lr.p_formatted)} ${makeSigBadge(lr.p_value, lr.stars)}</div>
        <div class="stat-kpi-sub">精確 p = ${lr.p_value < 0.0001 ? lr.p_value.toExponential(3) : fmtNum(lr.p_value, 6)}</div>
      </div>
    ` : `
      <div class="stat-kpi">
        <div class="stat-kpi-label">總樣本 / 事件數</div>
        <div class="stat-kpi-val">${res.N} / ${res.total_events}</div>
        <div class="stat-kpi-sub">設限數：${res.N - res.total_events}</div>
      </div>
    `;

    const pairwiseHtml = (res.pairwise_logrank && res.pairwise_logrank.length > 0) ? `
      <div class="card">
        <div class="card-header"><div><h2>兩兩 Log-Rank 事後比較（Bonferroni 校正）</h2></div></div>
        <div class="table-scroll">
          <table class="pub-table">
            <thead><tr><th>比較組別</th><th class="num-col">χ²</th><th class="num-col">Raw p</th><th class="num-col">Bonferroni p</th><th class="num-col">顯著性</th></tr></thead>
            <tbody>
              ${res.pairwise_logrank.map((r) => `
                <tr>
                  <td><strong>${escapeHtml(r.group1)}</strong> vs. <strong>${escapeHtml(r.group2)}</strong></td>
                  <td class="num-col">${fmtNum(r.chi2, 3)}</td>
                  <td class="num-col">${r.p_raw < 0.0001 ? "< 0.0001" : fmtNum(r.p_raw, 4)}</td>
                  <td class="num-col">${escapeHtml(r.p_formatted)}</td>
                  <td class="num-col">${makeSigBadge(r.p_adj, r.stars)}</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </div>
    ` : "";

    out.innerHTML = `
      ${makeApaCard(res.apa)}
      <div class="stat-kpi-strip">${lrStrip}</div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2>Kaplan-Meier Overall Survival 曲線圖</h2>
            <p class="card-subtitle">含 Greenwood Log-log 95% CI、設限標記與 Number at Risk 風險人數表（亦可至「可投稿級繪圖」細部微調字型與座標軸）</p>
          </div>
          <div class="btn-row">
            <button id="btn-km-dl-png" class="btn btn-primary btn-sm">下載 300 DPI PNG</button>
            <button id="btn-km-dl-svg" class="btn btn-secondary btn-sm">下載向量 SVG</button>
          </div>
        </div>
        <div class="embedded-plot-wrap">
          <img src="${res.image_data_url}" alt="Kaplan-Meier Overall Survival Plot" />
        </div>
      </div>

      <div class="card">
        <div class="card-header"><div><h2>各組存活時間與里程碑存活率</h2></div></div>
        <div class="table-scroll">
          <table class="pub-table">
            <thead>
              <tr>
                <th>組別</th>
                <th class="num-col">N</th>
                <th class="num-col">Events</th>
                <th class="num-col">Censored</th>
                <th class="num-col">Median OS (95% CI)</th>
                ${res.landmarks.map((t) => `<th class="num-col">${t}-單位存活率</th>`).join("")}
              </tr>
            </thead>
            <tbody>
              ${res.groups.map((g) => `
                <tr>
                  <td><strong>${escapeHtml(g.name)}</strong></td>
                  <td class="num-col">${g.n}</td>
                  <td class="num-col">${g.events}</td>
                  <td class="num-col">${g.censored}</td>
                  <td class="num-col">${g.median_os !== null ? `${fmtNum(g.median_os, 1)} [${g.median_ci_low !== null ? fmtNum(g.median_ci_low, 1) : "NA"}, ${g.median_ci_high !== null ? fmtNum(g.median_ci_high, 1) : "NR"}]` : "Not Reached"}</td>
                  ${res.landmarks.map((t) => `<td class="num-col">${g.landmarks[String(t)]}%</td>`).join("")}
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </div>

      ${pairwiseHtml}
    `;
    wireCopyButtons(out);

    const kmCfg = () => ({
      time_col: $("km-time").value,
      event_col: $("km-event").value,
      event_value: $("km-event-val").value,
      group_col: $("km-group").value,
      km_ci: $("km-ci").checked,
      km_censor: $("km-censor").checked,
      km_risk: $("km-risk").checked,
      palette: $("km-palette").value,
      dpi: 300,
    });
    $("btn-km-dl-png").addEventListener("click", () => exportCustomPlot("export_km_plot", kmCfg(), "png", "km_overall_survival"));
    $("btn-km-dl-svg").addEventListener("click", () => exportCustomPlot("export_km_plot", kmCfg(), "svg", "km_overall_survival"));
  }

  function renderCoxResult(res) {
    const out = $("stats-results");
    out.innerHTML = `
      ${makeApaCard(res.apa)}
      <div class="stat-kpi-strip">
        <div class="stat-kpi">
          <div class="stat-kpi-label">樣本數 / 事件數</div>
          <div class="stat-kpi-val">${res.N} / ${res.events}</div>
          <div class="stat-kpi-sub">Ties = ${escapeHtml(res.ties)}, df = ${res.df}</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">Likelihood Ratio 檢定</div>
          <div class="stat-kpi-val">${fmtNum(res.lr_chi2, 2)}</div>
          <div class="stat-kpi-sub">p = ${escapeHtml(res.lr_p_formatted)}</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">Global Wald / Score</div>
          <div class="stat-kpi-val">${fmtNum(res.wald_chi2, 2)} / ${fmtNum(res.score_chi2, 2)}</div>
          <div class="stat-kpi-sub">Wald p=${escapeHtml(res.wald_p_formatted)} · Score p=${escapeHtml(res.score_p_formatted)}</div>
        </div>
        <div class="stat-kpi">
          <div class="stat-kpi-label">Harrell's C-index</div>
          <div class="stat-kpi-val">${res.c_index !== null ? fmtNum(res.c_index, 3) : "—"}</div>
          <div class="stat-kpi-sub">模型區辨能力指標 (0.5–1.0)</div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2>Cox 比例風險迴歸係數與 Hazard Ratio 表</h2>
            <p class="card-subtitle">${res.ref_notes.length ? `類別參照組（Reference）：${res.ref_notes.map(escapeHtml).join("、")}` : "連續共變項 HR 代表每增加 1 單位之風險比"}</p>
          </div>
        </div>
        <div class="table-scroll">
          <table class="pub-table">
            <thead>
              <tr>
                <th>共變項 (Covariate)</th>
                <th class="num-col">β (coef)</th>
                <th class="num-col">SE(β)</th>
                <th class="num-col">Hazard Ratio (HR)</th>
                <th class="num-col">95% CI</th>
                <th class="num-col">Wald z</th>
                <th class="num-col">p 值</th>
                <th class="num-col">顯著性</th>
              </tr>
            </thead>
            <tbody>
              ${res.terms.map((t) => `
                <tr>
                  <td><strong>${escapeHtml(t.term)}</strong></td>
                  <td class="num-col">${fmtNum(t.beta, 4)}</td>
                  <td class="num-col">${fmtNum(t.se, 4)}</td>
                  <td class="num-col"><strong>${fmtNum(t.hr, 3)}</strong></td>
                  <td class="num-col">[${fmtNum(t.ci95_low, 3)}, ${fmtNum(t.ci95_high, 3)}]</td>
                  <td class="num-col">${fmtNum(t.z_stat, 3)}</td>
                  <td class="num-col">${escapeHtml(t.p_formatted)}</td>
                  <td class="num-col">${makeSigBadge(t.p_value, t.stars)}</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2>Hazard Ratio 森林圖 (Forest Plot)</h2>
            <p class="card-subtitle">對數刻度呈現各共變項之 HR 與 95% 信賴區間，虛線為 HR = 1.0 無效線</p>
          </div>
          <div class="btn-row">
            <button id="btn-cox-dl-png" class="btn btn-primary btn-sm">下載 300 DPI PNG</button>
            <button id="btn-cox-dl-svg" class="btn btn-secondary btn-sm">下載向量 SVG</button>
          </div>
        </div>
        <div class="embedded-plot-wrap">
          <img src="${res.forest_data_url}" alt="Cox PH Forest Plot" />
        </div>
      </div>
    `;
    wireCopyButtons(out);

    const coxCfg = () => ({
      time_col: $("cox-time").value,
      event_col: $("cox-event").value,
      event_value: $("cox-event-val").value,
      ties: $("cox-ties").value,
      covariates: Array.from($("cox-covariates").querySelectorAll("input:checked")).map((i) => i.value),
      dpi: 300,
    });
    $("btn-cox-dl-png").addEventListener("click", () => exportCustomPlot("export_cox_forest", coxCfg(), "png", "cox_forest_plot"));
    $("btn-cox-dl-svg").addEventListener("click", () => exportCustomPlot("export_cox_forest", coxCfg(), "svg", "cox_forest_plot"));
  }

  async function exportCustomPlot(pyFn, cfg, fmt, baseName) {
    try {
      const res = JSON.parse(await callPython(pyFn, JSON.stringify(cfg), fmt));
      if (!res.ok) throw new Error(res.error);
      let blob;
      let ext;
      if (fmt === "svg") {
        blob = new Blob([res.content], { type: "image/svg+xml;charset=utf-8" });
        ext = "svg";
      } else {
        const binStr = atob(res.content_b64);
        const bytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
        blob = new Blob([bytes], { type: "image/png" });
        ext = `${cfg.dpi || 300}dpi.png`;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${baseName}.${ext}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast(`已匯出 ${baseName}.${ext}`, "success");
    } catch (err) {
      showToast(`匯出失敗：${err.message}`, "error");
    }
  }

  function renderPearsonResult(res) {
    const out = $("stats-results");
    if (res.test === "pearson_pairwise" || res.test === "spearman_pairwise" || res.test === "kendall_pairwise") {
      const isSpearman = res.test === "spearman_pairwise";
      const isKendall = res.test === "kendall_pairwise";
      const isRank = isSpearman || isKendall;
      const sym = isKendall ? "Kendall's τ-b" : (isSpearman ? "Spearman ρ" : "Pearson r");
      const sqLabel = isKendall ? "τ² (等級關聯)" : (isSpearman ? "ρ² (等級解釋量)" : "決定係數 R²");
      const sign = (res.intercept || 0) >= 0 ? "+" : "−";
      out.innerHTML = `
        ${makeApaCard(res.apa)}

        <div class="stat-kpi-strip">
          <div class="stat-kpi">
            <div class="stat-kpi-label">${sym}</div>
            <div class="stat-kpi-val">${fmtNum(res.r, 4)}</div>
            <div class="stat-kpi-sub">95% CI ${res.ci95_low !== null ? `[${fmtNum(res.ci95_low, 3)}, ${fmtNum(res.ci95_high, 3)}]` : "N/A"}</div>
          </div>
          <div class="stat-kpi">
            <div class="stat-kpi-label">${sqLabel}</div>
            <div class="stat-kpi-val">${fmtNum(res.r_sq, 4)}</div>
            <div class="stat-kpi-sub">解釋比例：${(res.r_sq * 100).toFixed(1)}%</div>
          </div>
          <div class="stat-kpi">
            <div class="stat-kpi-label">t 統計量 (df)</div>
            <div class="stat-kpi-val">${res.t_stat !== null && res.t_stat !== undefined ? fmtNum(res.t_stat, 4) : "—"}</div>
            <div class="stat-kpi-sub">df = ${res.df}（有效配對 n = ${res.n}）</div>
          </div>
          <div class="stat-kpi">
            <div class="stat-kpi-label">雙尾 p 值</div>
            <div class="stat-kpi-val">${escapeHtml(res.p_formatted)} ${makeSigBadge(res.p_value, res.stars)}</div>
            <div class="stat-kpi-sub">精確 p = ${res.p_value < 0.0001 ? res.p_value.toExponential(3) : fmtNum(res.p_value, 6)}</div>
          </div>
        </div>

        ${!isRank ? `
        <div class="assumption-box info">
          <strong>簡易線性迴歸方程式（OLS）：</strong>
          <span class="stat-inline">${escapeHtml(res.y_col)} = ${fmtNum(res.slope, 4)} × ${escapeHtml(res.x_col)} ${sign} ${fmtNum(Math.abs(res.intercept), 4)}</span>
        </div>` : ""}
      `;
      wireCopyButtons(out);
      return;
    }

    // Correlation Matrix
    const isSpearmanMat = res.test === "spearman_matrix";
    const isKendallMat = res.test === "kendall_matrix";
    const matLabel = isKendallMat ? "Kendall's τ-b 等級" : (isSpearmanMat ? "Spearman 等級" : "Pearson 線性");
    function cellBg(r, diag) {
      if (diag) return "background:#f1f5f9;";
      if (r === null || r === undefined) return "";
      const alpha = Math.min(0.42, Math.abs(r) * 0.45);
      return r >= 0
        ? `background: rgba(15, 118, 110, ${alpha.toFixed(2)});`
        : `background: rgba(190, 18, 60, ${alpha.toFixed(2)});`;
    }

    out.innerHTML = `
      <div class="card">
        <div class="card-header">
          <div>
            <h2>多變數 ${matLabel}相關係數矩陣（Pairwise Complete）</h2>
            <p class="card-subtitle">各細格顯示相關係數、顯著性星號（* p&lt;.05, ** p&lt;.01, *** p&lt;.001）與雙尾 p 值；青綠色表正相關，玫紅色表負相關</p>
          </div>
        </div>
        <div class="table-scroll">
          <table class="pub-table">
            <thead>
              <tr>
                <th>變數</th>
                ${res.columns.map((c) => `<th style="text-align:center;">${escapeHtml(c)}</th>`).join("")}
              </tr>
            </thead>
            <tbody>
              ${res.matrix.map((row) => `
                <tr>
                  <td><strong>${escapeHtml(row.variable)}</strong></td>
                  ${row.cells.map((cell) => `
                    <td class="corr-cell" style="${cellBg(cell.r, cell.diag)}" title="n = ${cell.n}">
                      ${cell.diag ? "<strong>1.000</strong>" : (cell.r !== null ? `<strong>${fmtNum(cell.r, 3)}</strong> ${cell.stars !== "ns" ? cell.stars : ""}<span class="corr-p">p=${escapeHtml(cell.p_formatted)}</span>` : "NA")}
                    </td>
                  `).join("")}
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function areStatParamsReady(method) {
    if (!state.summary) return false;
    if (method === "desc") return true;
    if (method === "ttest") {
      const mode = $("ttest-mode").value;
      if (mode === "paired") {
        const p1 = $("ttest-pair1").value;
        const p2 = $("ttest-pair2").value;
        return Boolean(p1 && p2 && p1 !== p2);
      }
      const out = $("ttest-outcome").value;
      const grp = $("ttest-group").value;
      const g1 = $("ttest-g1").value;
      const g2 = $("ttest-g2").value;
      return Boolean(out && grp && g1 && g2 && g1 !== g2);
    }
    if (method === "anova") {
      return Boolean($("anova-outcome").value && $("anova-group").value);
    }
    if (method === "nonparam") {
      const mode = $("np-mode").value;
      if (mode === "wilcoxon") {
        const p1 = $("np-pair1").value;
        const p2 = $("np-pair2").value;
        return Boolean(p1 && p2 && p1 !== p2);
      }
      if (mode === "mann_whitney") {
        const out = $("np-outcome").value;
        const grp = $("np-group").value;
        const g1 = $("np-g1").value;
        const g2 = $("np-g2").value;
        return Boolean(out && grp && g1 && g2 && g1 !== g2);
      }
      return Boolean($("np-outcome").value && $("np-group").value);
    }
    if (method === "chisq") {
      const r = $("chisq-row").value;
      const c = $("chisq-col").value;
      return Boolean(r && c && r !== c);
    }
    if (method === "pearson") {
      if ($("pearson-mode").value === "matrix") {
        return $("pearson-matrix-cols").querySelectorAll("input:checked").length >= 2;
      }
      const x = $("pearson-x").value;
      const y = $("pearson-y").value;
      return Boolean(x && y && x !== y);
    }
    if (method === "km") {
      return Boolean($("km-time").value && $("km-event").value && $("km-event-val").value.trim() !== "");
    }
    if (method === "cox") {
      const covs = $("cox-covariates").querySelectorAll("input:checked").length;
      return Boolean($("cox-time").value && $("cox-event").value && $("cox-event-val").value.trim() !== "" && covs >= 1);
    }
    return false;
  }

  function setPlotChartModeUI(chart) {
    const alias = { box: "boxplot", scatter: "scatterplot", bar: "barplot" };
    chart = alias[chart] || chart;
    state.activeChart = chart;
    if ($("plot-type-select").value !== chart) {
      $("plot-type-select").value = chart;
    }

    $("opts-bar").classList.toggle("hidden", chart !== "barplot");
    $("opts-box").classList.toggle("hidden", chart !== "boxplot");
    $("opts-scatter").classList.toggle("hidden", !["scatterplot", "lineplot", "regplot", "residplot", "lmplot"].includes(chart));
    $("opts-dist").classList.toggle("hidden", !["histplot", "kdeplot"].includes(chart));
    $("opts-matrix").classList.toggle("hidden", !["heatmap", "clustermap"].includes(chart));
    $("opts-km").classList.toggle("hidden", chart !== "km");

    const multiKinds = {
      catplot: [["box", "Box"], ["bar", "Bar"], ["violin", "Violin"], ["strip", "Strip"], ["swarm", "Swarm"], ["point", "Point"], ["boxen", "Boxen"]],
      displot: [["hist", "Hist"], ["kde", "KDE"], ["ecdf", "ECDF"]],
      relplot: [["scatter", "Scatter"], ["line", "Line"]],
      jointplot: [["scatter", "Scatter"], ["reg", "Reg"], ["kde", "KDE"], ["hist", "Hist"], ["hex", "Hex"]],
    };
    const isMulti = Boolean(multiKinds[chart] || chart === "pairplot");
    $("opts-multi").classList.toggle("hidden", !isMulti);
    $("multi-kind-wrap").classList.toggle("hidden", !multiKinds[chart]);
    $("pair-corner-wrap").classList.toggle("hidden", chart !== "pairplot");
    if (multiKinds[chart]) {
      const kSel = $("multi-kind");
      kSel.innerHTML = "";
      multiKinds[chart].forEach(([val, lbl]) => {
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = lbl;
        kSel.appendChild(opt);
      });
    }

    ["plot-xmin", "plot-xmax", "plot-xstep", "plot-ymin", "plot-ymax", "plot-ystep"].forEach((id) => {
      $(id).value = "";
    });
    syncPlotVariableSelectors();
  }

  async function syncPlotToStatisticalTest(method, res) {
    if (method === "ttest") {
      if ($("ttest-mode").value === "paired") {
        setPlotChartModeUI("scatterplot");
        $("plot-x").value = $("ttest-pair1").value;
        $("plot-y").value = $("ttest-pair2").value;
        $("plot-hue").value = "";
      } else {
        setPlotChartModeUI("boxplot");
        $("plot-x").value = $("ttest-group").value;
        $("plot-y").value = $("ttest-outcome").value;
        $("plot-hue").value = "";
      }
    } else if (method === "anova") {
      setPlotChartModeUI("boxplot");
      $("plot-x").value = $("anova-group").value;
      $("plot-y").value = $("anova-outcome").value;
      $("plot-hue").value = "";
    } else if (method === "nonparam") {
      const npMode = $("np-mode").value;
      if (npMode === "wilcoxon") {
        setPlotChartModeUI("scatterplot");
        $("plot-x").value = $("np-pair1").value;
        $("plot-y").value = $("np-pair2").value;
        $("plot-hue").value = "";
      } else {
        setPlotChartModeUI("boxplot");
        $("plot-x").value = $("np-group").value;
        $("plot-y").value = $("np-outcome").value;
        $("plot-hue").value = "";
      }
    } else if (method === "pearson") {
      setPlotChartModeUI("scatterplot");
      if ($("pearson-mode").value !== "matrix") {
        $("plot-x").value = $("pearson-x").value;
        $("plot-y").value = $("pearson-y").value;
      }
      $("plot-hue").value = "";
    } else if (method === "km") {
      setPlotChartModeUI("km");
      $("plot-x").value = $("km-time").value;
      $("plot-y").value = $("km-event").value;
      $("plot-hue").value = $("km-group").value;
      $("plot-km-event-val").value = $("km-event-val").value;
      $("plot-km-ci").checked = $("km-ci").checked;
      $("plot-km-censor").checked = $("km-censor").checked;
      $("plot-km-risk").checked = $("km-risk").checked;
      $("plot-palette").value = $("km-palette").value;
      updatePaletteSwatch();
    } else if (method === "cox") {
      const covs = Array.from($("cox-covariates").querySelectorAll("input:checked")).map((i) => i.value);
      state.coxForestCovariates = covs;
      setPlotChartModeUI("cox_forest");
      $("plot-x").value = $("cox-time").value;
      $("plot-y").value = $("cox-event").value;
      if (covs.length > 0) $("plot-hue").value = covs[0];
      $("plot-km-event-val").value = $("cox-event-val").value;
    } else if (method === "chisq") {
      setPlotChartModeUI("countplot");
      $("plot-x").value = $("chisq-row").value;
      $("plot-hue").value = $("chisq-col").value;
    } else {
      setPlotChartModeUI("barplot");
    }

    // Update synced statistical result banner in Step 3
    const banner = $("plot-synced-stats");
    const methodNames = {
      desc: "描述統計 & 常態性",
      ttest: "有母數 t 檢定",
      anova: "One-way ANOVA",
      nonparam: "無母數檢定",
      chisq: "卡方 / Fisher 檢定",
      pearson: "相關分析",
      km: "KM 存活分析 (Overall Survival)",
      cox: "Cox 比例風險迴歸",
    };
    $("plot-synced-title").textContent = `最新統計檢定結果 · ${methodNames[method] || method}`;
    $("plot-synced-apa").textContent = res.apa || "已完成統計計算，可點擊右側按鈕檢視完整數據報表。";
    banner.classList.remove("hidden");

    await renderPlot();
  }

  function clearStatsOutput(errorMsg = null) {
    $("step2-next-bar").classList.add("hidden");
    $("plot-synced-stats").classList.add("hidden");
    if (errorMsg) {
      $("stats-results").innerHTML = `
        <div class="card assumption-box warn" role="alert">
          <strong>無法執行此統計檢定：</strong>
          <span>${escapeHtml(errorMsg)}</span>
        </div>
      `;
    } else {
      $("stats-results").innerHTML = `
        <div class="card result-placeholder">
          <p>設定上方變數參數後，系統將自動計算並顯示標準期刊表格與 APA 格式摘要。</p>
        </div>
      `;
    }
  }

  async function executeSelectedStat(method, { autoAdvance = false } = {}) {
    if (!state.summary) return;
    $("step2-next-bar").classList.add("hidden");
    if (autoAdvance) {
      showWorkflowLoader("正在執行統計檢定與繪製預設圖表...");
    }
    try {
      let jsonStr = "";
      if (method === "desc") {
        jsonStr = await callPython("run_descriptive", $("desc-group").value, $("desc-var").value);
      } else if (method === "ttest") {
        const tMode = $("ttest-mode").value;
        if (tMode === "paired") {
          jsonStr = await callPython("run_paired_ttest", $("ttest-pair1").value, $("ttest-pair2").value, $("ttest-alt").value);
        } else {
          jsonStr = await callPython(
            "run_welch_ttest",
            $("ttest-outcome").value,
            $("ttest-group").value,
            $("ttest-g1").value,
            $("ttest-g2").value,
            $("ttest-alt").value,
            tMode === "student"
          );
        }
      } else if (method === "nonparam") {
        const npMode = $("np-mode").value;
        if (npMode === "mann_whitney") {
          jsonStr = await callPython(
            "run_mann_whitney",
            $("np-outcome").value,
            $("np-group").value,
            $("np-g1").value,
            $("np-g2").value,
            $("np-alt").value
          );
        } else if (npMode === "wilcoxon") {
          jsonStr = await callPython("run_wilcoxon_signed", $("np-pair1").value, $("np-pair2").value, $("np-alt").value);
        } else {
          jsonStr = await callPython("run_kruskal_wallis", $("np-outcome").value, $("np-group").value, $("np-dunn").checked);
        }
      } else if (method === "anova") {
        jsonStr = await callPython(
          "run_oneway_anova",
          $("anova-outcome").value,
          $("anova-group").value,
          $("anova-tukey").checked
        );
      } else if (method === "cox") {
      const covs = Array.from($("cox-covariates").querySelectorAll("input:checked")).map((i) => i.value);
      state.coxForestCovariates = covs;
      setPlotChartModeUI("cox_forest");
      $("plot-x").value = $("cox-time").value;
      $("plot-y").value = $("cox-event").value;
      if (covs.length > 0) $("plot-hue").value = covs[0];
      $("plot-km-event-val").value = $("cox-event-val").value;
    } else if (method === "chisq") {
        jsonStr = await callPython(
          "run_chi_square",
          $("chisq-row").value,
          $("chisq-col").value,
          $("chisq-yates").checked
        );
      } else if (method === "pearson") {
        const corrMethod = $("corr-method").value;
        const mode = $("pearson-mode").value;
        const checkedCols = Array.from($("pearson-matrix-cols").querySelectorAll("input:checked")).map((i) => i.value);
        jsonStr = await callPython(
          "run_correlation",
          corrMethod,
          mode,
          $("pearson-x").value,
          $("pearson-y").value,
          JSON.stringify(checkedCols)
        );
      } else if (method === "km") {
        jsonStr = await callPython(
          "run_km_survival",
          $("km-time").value,
          $("km-event").value,
          $("km-event-val").value,
          $("km-group").value,
          $("km-ci").checked,
          $("km-censor").checked,
          $("km-risk").checked,
          $("km-palette").value
        );
      } else if (method === "cox") {
        const covs = Array.from($("cox-covariates").querySelectorAll("input:checked")).map((i) => i.value);
        jsonStr = await callPython(
          "run_cox_regression",
          $("cox-time").value,
          $("cox-event").value,
          $("cox-event-val").value,
          JSON.stringify(covs),
          $("cox-ties").value
        );
      }

      const res = JSON.parse(jsonStr);
      if (res.error) {
        clearStatsOutput(res.error);
        showToast(res.error, "error");
        return;
      }

      if (res.test === "descriptive") renderDescriptiveResult(res);
      else if (res.test === "welch_ttest") renderWelchTtestResult(res);
      else if (res.test === "paired_ttest") renderPairedTtestResult(res);
      else if (res.test === "mann_whitney") renderMannWhitneyResult(res);
      else if (res.test === "wilcoxon_signed") renderWilcoxonResult(res);
      else if (res.test === "kruskal_wallis") renderKruskalResult(res);
      else if (res.test === "oneway_anova") renderAnovaResult(res);
      else if (res.test === "chi_square") renderChiSquareResult(res);
      else if (res.test === "pearson_pairwise" || res.test === "pearson_matrix" || res.test === "spearman_pairwise" || res.test === "spearman_matrix" || res.test === "kendall_pairwise" || res.test === "kendall_matrix") renderPearsonResult(res);
      else if (res.test === "km_survival") renderKmSurvivalResult(res);
      else if (res.test === "cox_regression") renderCoxResult(res);

      // Build clean snapshot for Handover Studio
      const methodBtn = document.querySelector(`.method-btn[data-method="${method}"] .method-name`);
      const methodTitle = methodBtn ? methodBtn.textContent.trim() : method;
      const cloneOut = $("stats-results").cloneNode(true);
      cloneOut.querySelectorAll(".btn-copy-apa, .btn-copy-table, button").forEach((b) => b.remove());
      state.lastStatRecord = {
        kind: "stat",
        filename: state.datasetName || "未命名資料檔",
        title: `${methodTitle}（${res.test || method}）`,
        methodLabel: methodTitle,
        summary: res.apa || "",
        htmlSnippet: cloneOut.innerHTML,
      };
      if (window.HandoverBridge) {
        window.HandoverBridge.addRecord(state.lastStatRecord);
      }

      if (autoAdvance) {
        await syncPlotToStatisticalTest(method, res);
        $("step2-next-text").textContent = "已完成統計檢定並同步備妥預設圖表，檢視下方結果後即可點擊前往「03. 畫布微調」。";
        $("step2-next-bar").classList.remove("hidden");
        requestAnimationFrame(() => {
          focusElementsWithGlow([$("step2-next-bar"), $("stats-results")], $("step2-next-bar"));
          $("btn-confirm-step2").focus({ preventScroll: true });
        });
        showToast("統計檢定完成！檢視結果後可點擊「確認並前往 03. 畫布微調」。", "success");
      }
    } catch (err) {
      console.error(err);
      clearStatsOutput(err.message);
      showToast(`統計計算失敗：${err.message}`, "error");
    } finally {
      if (autoAdvance) hideWorkflowLoader();
    }
  }

  // ==================== Tab 3: Publication Plot Studio ====================
  function updatePaletteSwatch() {
    const pal = $("plot-palette").value;
    const colors = PALETTE_SWATCHES[pal] || PALETTE_SWATCHES.npg;
    $("palette-swatch").innerHTML = colors.map((c) => `<span style="background:${c}"></span>`).join("");
  }

  function collectPlotConfig() {
    const chart = state.activeChart;
    const mKind = $("multi-kind").value || "box";
    return {
      chart_type: chart,
      x_col: $("plot-x").value,
      y_col: $("plot-y").value,
      hue_col: $("plot-hue").value,
      box_points: $("box-points").checked,
      box_mean: $("box-mean").checked,
      box_notch: $("box-notch").checked,
      box_width: parseFloat($("box-width").value),
      scatter_reg: $("scatter-reg").checked,
      scatter_annot: $("scatter-annot").checked,
      scatter_size: parseFloat($("scatter-size").value),
      scatter_alpha: parseFloat($("scatter-alpha").value),
      bar_estimator: $("bar-estimator").value,
      bar_errorbar: $("bar-errorbar").value,
      bar_capsize: parseFloat($("bar-capsize").value),
      bar_err_lw: parseFloat($("bar-err-lw").value),
      bar_width: parseFloat($("bar-width").value),
      bar_fill: $("bar-fill").checked,
      bar_hatch: $("bar-hatch").value,
      bar_points: $("bar-points").checked,
      bar_values: $("bar-values").checked,
      cat_order: chart === "barplot" ? state.barOrder : [],
      bar_brackets: chart === "barplot" ? state.barBrackets : [],
      hist_bins: $("hist-bins").value,
      hist_kde: $("hist-kde").checked,
      kde_fill: $("kde-fill").checked,
      heatmap_cmap: $("heatmap-cmap").value,
      heatmap_annot: $("heatmap-annot").checked,
      catplot_kind: mKind,
      displot_kind: mKind,
      relplot_kind: mKind,
      jointplot_kind: mKind,
      pair_corner: $("pair-corner").checked,
      km_event_val: $("plot-km-event-val").value,
      km_ci: $("plot-km-ci").checked,
      km_censor: $("plot-km-censor").checked,
      km_risk: $("plot-km-risk").checked,
      cox_covariates: chart === "cox_forest" ? (state.coxForestCovariates && state.coxForestCovariates.length > 0 ? state.coxForestCovariates : [$("plot-hue").value].filter(Boolean)) : [],
      cox_ties: $("cox-ties") ? $("cox-ties").value : "efron",
      palette: $("plot-palette").value,
      style: $("plot-style").value,
      legend_pos: $("plot-legend-pos").value,
      despine: $("plot-despine").checked,
      ygrid: $("plot-ygrid").checked,
      font_family: $("plot-font-family").value,
      font_title: parseFloat($("font-title").value),
      font_label: parseFloat($("font-label").value),
      font_tick: parseFloat($("font-tick").value),
      font_legend: parseFloat($("font-legend").value),
      title: $("plot-title").value,
      xlabel: $("plot-xlabel").value,
      ylabel: $("plot-ylabel").value,
      ymin: $("plot-ymin").value,
      ymax: $("plot-ymax").value,
      ystep: $("plot-ystep").value,
      xmin: $("plot-xmin").value,
      xmax: $("plot-xmax").value,
      xstep: $("plot-xstep").value,
      xrot: parseFloat($("plot-xrot").value),
      width: parseFloat($("plot-width").value) || 7.0,
      height: parseFloat($("plot-height").value) || 5.0,
      dpi: parseInt($("plot-dpi").value, 10) || 300,
    };
  }

  async function renderPlot() {
    if (!state.ready || !state.summary) return;
    const cfg = collectPlotConfig();
    $("plot-meta-badge").textContent = `${cfg.width.toFixed(1)} × ${cfg.height.toFixed(1)} in · ${cfg.dpi} DPI`;
    $("plot-loading").classList.remove("hidden");

    try {
      await ensureCJKFontIfNeeded(cfg);
      const res = JSON.parse(await callPython("render_plot_preview", JSON.stringify(cfg)));
      if (!res.ok) {
        $("plot-preview-img").classList.add("hidden");
        $("plot-empty-msg").classList.remove("hidden");
        $("plot-empty-msg").textContent = `繪圖提示：${res.error}`;
        $("btn-download-png").disabled = true;
        $("btn-download-svg").disabled = true;
        $("btn-pin-plot-to-handover").disabled = true;
      } else {
        $("plot-preview-img").src = res.image_data_url;
        $("plot-preview-img").classList.remove("hidden");
        $("plot-empty-msg").classList.add("hidden");
        $("btn-download-png").disabled = false;
        $("btn-download-svg").disabled = false;
        $("btn-pin-plot-to-handover").disabled = false;
        state.plotRenderedOnce = true;
        updatePlotCaption();
        const capEl = $("plot-caption");
        state.lastPlotRecord = {
          kind: "plot",
          filename: state.datasetName || "未命名資料檔",
          title: (cfg.title && cfg.title.trim()) ? cfg.title.trim() : `Seaborn 圖表（${state.activeChart}）`,
          methodLabel: state.activeChart,
          summary: capEl && !capEl.classList.contains("hidden") ? capEl.textContent.trim() : `${cfg.x || ""} vs ${cfg.y || ""}`.trim(),
          imageDataUrl: res.image_data_url,
        };
        if (window.HandoverBridge) {
          window.HandoverBridge.addRecord(state.lastPlotRecord);
        }
      }
    } catch (err) {
      console.error(err);
      showToast(`繪圖失敗：${err.message}`, "error");
    } finally {
      $("plot-loading").classList.add("hidden");
    }
  }

  function schedulePlotRender() {
    if (!$("plot-auto-render").checked || !state.summary) return;
    clearTimeout(state.plotDebounceTimer);
    state.plotDebounceTimer = setTimeout(() => {
      renderPlot();
    }, 240);
  }

  async function downloadPlot(fmt) {
    if (!state.ready || !state.summary) return;
    const cfg = collectPlotConfig();
    const btn = fmt === "svg" ? $("btn-download-svg") : $("btn-download-png");
    const origText = btn.textContent;
    btn.disabled = true;

    try {
      await ensureCJKFontIfNeeded(cfg);
      const res = JSON.parse(await callPython("export_plot_file", JSON.stringify(cfg), fmt));
      if (!res.ok) throw new Error(res.error);

      const baseName = `biostat_${cfg.chart_type}_${cfg.y_col || "figure"}`.replace(/[^a-zA-Z0-9_\u4e00-\u9fff-]+/g, "_");
      let blob;
      let ext;
      if (fmt === "svg") {
        blob = new Blob([res.content], { type: "image/svg+xml;charset=utf-8" });
        ext = "svg";
      } else {
        const binStr = atob(res.content_b64);
        const bytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
        blob = new Blob([bytes], { type: "image/png" });
        ext = `${cfg.dpi}dpi.png`;
      }

      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${baseName}.${ext}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast(`已匯出 ${baseName}.${ext}`, "success");
    } catch (err) {
      showToast(`匯出失敗：${err.message}`, "error");
    } finally {
      btn.disabled = false;
      if (origText) btn.blur();
    }
  }

  // ==================== Event Wiring ====================
  function bindEvents() {
    // Primary Tabs (always clickable so user can jump back anytime)
    document.querySelectorAll(".nav-tab").forEach((tab) => {
      tab.addEventListener("click", () => switchPrimaryTab(tab.dataset.tab));
    });

    $("btn-confirm-step1").addEventListener("click", () => {
      switchPrimaryTab("stats");
      requestAnimationFrame(() => {
        focusElementsWithGlow([
          document.querySelector("#stats-workspace .stats-nav-card"),
          document.querySelector("#stats-workspace .stats-config-card"),
        ]);
      });
    });

    $("btn-confirm-step2").addEventListener("click", () => {
      switchPrimaryTab("plot");
      requestAnimationFrame(() => {
        focusElementsWithGlow([
          $("plot-synced-stats"),
          document.querySelector("#plot-workspace .plot-sidebar"),
          document.querySelector("#plot-workspace .plot-stage"),
        ]);
      });
    });

    $("btn-pin-stat-to-handover").addEventListener("click", () => {
      if (!state.lastStatRecord || !window.HandoverBridge) return;
      window.HandoverBridge.addRecord(state.lastStatRecord, { force: true });
      showToast("已將目前統計檢定結果加入「04. 交接檔編輯」紀錄庫！", "success");
    });

    $("btn-pin-plot-to-handover").addEventListener("click", () => {
      if (!state.lastPlotRecord || !window.HandoverBridge) return;
      window.HandoverBridge.addRecord(state.lastPlotRecord, { force: true });
      showToast("已將目前圖表加入「04. 交接檔編輯」紀錄庫！", "success");
    });

    $("btn-confirm-step3").addEventListener("click", () => {
      switchPrimaryTab("dashboard");
    });

    $("btn-back-to-stats").addEventListener("click", () => {
      switchPrimaryTab("stats");
      requestAnimationFrame(() => {
        focusElementsWithGlow([$("stats-results")]);
      });
    });

    // Sample dataset buttons
    const loadSample = async () => {
      if (!state.ready) {
        showToast("Python 引擎尚未就緒，請稍候再試。", "warn");
        return;
      }
      const sName = window.SAMPLE_DATASET_NAME || "sample_clinical_trial.csv";
      let csvText = typeof window.SAMPLE_DATASET_CSV === "string" ? window.SAMPLE_DATASET_CSV : "";
      if (!csvText) {
        try {
          const resp = await fetch("./sample_clinical_trial.csv");
          if (resp.ok) csvText = await resp.text();
        } catch (_) {}
      }
      if (!csvText) {
        showToast("找不到內建範例資料（sample_clinical_trial.csv）。", "error");
        return;
      }
      registerDatasetEntry(sName, csvText);
      renderMultiFileBar(sName);
      await loadCsvIntoEngine(csvText, sName);
    };
    $("btn-load-sample").addEventListener("click", loadSample);
    $("btn-load-sample-header").addEventListener("click", loadSample);
    document.querySelectorAll(".btn-load-sample-inline").forEach((b) => b.addEventListener("click", loadSample));

    // Median / Cutoff Split Tool
    if ($("split-method")) {
      $("split-method").addEventListener("change", (e) => {
        $("split-custom-wrap").classList.toggle("hidden", e.target.value !== "custom");
      });
    }
    if ($("btn-apply-split")) {
      $("btn-apply-split").addEventListener("click", async () => {
        if (!state.summary) {
          showToast("請先載入資料集。", "warn");
          return;
        }
        const col = $("split-col").value;
        const method = $("split-method").value;
        const customVal = $("split-custom-val").value;
        const highRule = $("split-rule").value;
        const newName = $("split-new-name").value;
        try {
          const res = JSON.parse(await callPython("binarize_column_by_cutoff", col, method, customVal, highRule, newName));
          if (res.error) {
            showToast(res.error, "error");
            return;
          }
          state.summary = res.summary;
          state.cleanLogs.unshift(res.message);
          state.plotRenderedOnce = false;
          renderDataUI();
          populateAllVariableSelectors();
          if (window.HandoverBridge) {
            window.HandoverBridge.addRecord({
              kind: "dataset",
              filename: state.datasetName || "未命名資料檔",
              title: `高低表現分群：${res.new_col}`,
              summary: res.message,
            });
          }
          showToast(res.message, "success");
        } catch (err) {
          showToast(`分群失敗：${err.message}`, "error");
        }
      });
    }

    // File Dropzone
    const dropzone = $("dropzone");
    const fileInput = $("file-input");
    dropzone.addEventListener("click", () => fileInput.click());
    dropzone.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        fileInput.click();
      }
    });
    dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropzone.classList.add("drag-over");
    });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("drag-over"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("drag-over");
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        handleFileUpload(e.dataTransfer.files);
      }
    });
    fileInput.addEventListener("change", (e) => {
      if (e.target.files && e.target.files.length > 0) {
        handleFileUpload(e.target.files);
        e.target.value = "";
      }
    });

    // Multi-file Vertical Concat Merge & Clear
    $("btn-merge-datasets").addEventListener("click", async () => {
      if (!state.datasets || state.datasets.length < 2) return;
      showWorkflowLoader("正在縱向合併多個資料檔案...");
      try {
        const payload = state.datasets.map((d) => ({ name: d.name, csv: d.csvText }));
        const summary = JSON.parse(await callPython("merge_csv_datasets", JSON.stringify(payload)));
        if (summary.error) {
          showToast(summary.error, "error");
          return;
        }
        state.datasetName = `合併資料集 (${state.datasets.length} 檔)`;
        state.summary = summary;
        state.previewPage = 1;
        state.cleanLogs = [`已縱向合併 ${state.datasets.length} 個檔案（共 ${summary.rows} 列 × ${summary.cols} 欄，含 Source_File 欄位）`];
        state.plotRenderedOnce = false;
        renderDataUI();
        populateAllVariableSelectors();
        const mergedCsv = await callPython("export_clean_csv");
        if (window.DashboardBridge) window.DashboardBridge.loadCsvText(mergedCsv, state.datasetName);
        switchPrimaryTab("stats");
        requestAnimationFrame(() => {
          focusElementsWithGlow([
            document.querySelector("#stats-workspace .stats-nav-card"),
            document.querySelector("#stats-workspace .stats-config-card"),
          ]);
        });
        showToast(`已成功合併 ${state.datasets.length} 個檔案（${summary.rows} 列），並推進至「02. 統計檢定」！`, "success");
      } catch (err) {
        showToast(`合併失敗：${err.message}`, "error");
      } finally {
        hideWorkflowLoader();
      }
    });

    $("btn-clear-datasets").addEventListener("click", async () => {
      state.datasets = [];
      await resetWorkspaceToEmpty();
      showToast("已清空所有已上傳的資料檔案。", "info");
    });

    // Excel Sheet Switcher
    $("excel-sheet-select").addEventListener("change", async (e) => {
      if (!state.workbook) return;
      const sheetName = e.target.value;
      const csv = window.XLSX.utils.sheet_to_csv(state.workbook.wb.Sheets[sheetName], { blankrows: false });
      await loadCsvIntoEngine(csv, `${state.workbook.filename} [${sheetName}]`);
    });

    // Cleaning Controls (manual changes refresh data in background without forcing a tab jump)
    async function applyCleaningInBackground() {
      if (!state.summary) return;
      const strategy = $("clean-strategy").value;
      const scopeRaw = $("clean-scope").value;
      const scope = scopeRaw === "single" ? "selected" : scopeRaw;
      const selectedCols = scopeRaw === "single"
        ? [$("clean-single-col").value].filter(Boolean)
        : Array.from($("clean-col-picker").querySelectorAll("input:checked")).map((i) => i.value);
      const constVal = $("clean-constant-val").value;
      if (strategy === "impute_constant" && constVal.trim() === "") return;

      showWorkflowLoader("背景重新整理資料中...");
      try {
        // Restore raw first while preserving manual column type/scale overrides
        await callPython("restore_raw_data", true);
        const res = JSON.parse(
          await callPython("clean_missing_values", strategy, scope, JSON.stringify(selectedCols), constVal)
        );
        if (res.error) {
          showToast(res.error, "error");
          return;
        }
        state.summary = res.summary;
        state.previewPage = 1;
        state.cleanLogs.unshift(`手動更新：${res.message}`);
        state.plotRenderedOnce = false;
        renderDataUI();
        populateAllVariableSelectors();
        if (window.DashboardBridge) {
          const cleanedCsv = await callPython("export_clean_csv");
          if (cleanedCsv) window.DashboardBridge.loadCsvText(cleanedCsv, state.datasetName);
        }
        showToast(`已於背景重新整理資料：${res.message}`, "info");
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        hideWorkflowLoader();
      }
    }

    $("clean-strategy").addEventListener("change", (e) => {
      $("clean-constant-wrap").classList.toggle("hidden", e.target.value !== "impute_constant");
      applyCleaningInBackground();
    });
    $("clean-scope").addEventListener("change", (e) => {
      const val = e.target.value;
      $("clean-single-wrap").classList.toggle("hidden", val !== "single");
      $("clean-picker-wrap").classList.toggle("hidden", val !== "selected");
      applyCleaningInBackground();
    });
    $("clean-single-col").addEventListener("change", () => {
      if ($("clean-scope").value === "single") applyCleaningInBackground();
    });
    $("btn-clean-uncheck-all").addEventListener("click", () => {
      $("clean-col-picker").querySelectorAll("input").forEach((inp) => { inp.checked = false; });
    });
    $("btn-clean-check-missing").addEventListener("click", () => {
      const missCols = new Set((state.summary?.schema || []).filter((c) => c.missing_n > 0).map((c) => c.name));
      $("clean-col-picker").querySelectorAll("input").forEach((inp) => { inp.checked = missCols.has(inp.value); });
      if ($("clean-scope").value === "selected") applyCleaningInBackground();
    });
    $("clean-constant-val").addEventListener("change", () => {
      if ($("clean-strategy").value === "impute_constant") {
        applyCleaningInBackground();
      }
    });

    $("btn-apply-clean").addEventListener("click", applyCleaningInBackground);

    $("btn-reset-data").addEventListener("click", async () => {
      try {
        const res = JSON.parse(await callPython("reset_dataset"));
        if (res.error) {
          showToast(res.error, "error");
          return;
        }
        $("clean-strategy").value = "pairwise";
        $("clean-scope").value = "all";
        $("clean-col-picker").innerHTML = "";
        $("clean-single-wrap").classList.add("hidden");
        $("clean-picker-wrap").classList.add("hidden");
        $("clean-constant-wrap").classList.add("hidden");
        state.summary = res.summary;
        state.previewPage = 1;
        state.cleanLogs.unshift(res.message);
        renderDataUI();
        populateAllVariableSelectors();
        showToast(res.message, "info");
      } catch (err) {
        showToast(err.message, "error");
      }
    });

    $("btn-export-clean-csv").addEventListener("click", async () => {
      try {
        const csv = await callPython("export_clean_csv");
        const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `cleaned_${state.datasetName.replace(/\.[^.]+$/, "")}.csv`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showToast("已匯出清理後 CSV 檔案。", "success");
      } catch (err) {
        showToast(err.message, "error");
      }
    });

    // Preview Pagination & Filter
    $("preview-only-missing").addEventListener("change", () => {
      state.previewPage = 1;
      renderPreviewTable();
    });
    $("btn-page-prev").addEventListener("click", () => {
      if (state.previewPage > 1) {
        state.previewPage--;
        renderPreviewTable();
      }
    });
    $("btn-page-next").addEventListener("click", () => {
      state.previewPage++;
      renderPreviewTable();
    });

    // Statistical Analysis Sub-tabs (wait for user to click Execute button)
    function scheduleAutoStatRun(_method) {
      // Manual execution mode: only update UI/scale bar on selection; execute on button click.
    }
    state.scheduleAutoStatRun = scheduleAutoStatRun;

    $("btn-scale-switch").addEventListener("click", () => {
      if (typeof pendingScaleSwitch === "function") {
        pendingScaleSwitch();
      }
    });

    document.querySelectorAll(".method-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const method = btn.dataset.method;
        state.activeMethod = method;
        document.querySelectorAll(".method-btn").forEach((b) => b.classList.toggle("active", b === btn));
        document.querySelectorAll(".params-pane").forEach((p) => p.classList.toggle("active", p.id === `params-${method}`));
        clearStatsOutput();
        updateScaleAdvisor(method);
      });
    });

    // Listen to parameter changes inside Step 2 config card to refresh scale bar/advisor only
    document.querySelector("#panel-stats .stats-config-card").addEventListener("change", (e) => {
      if (e.target && e.target.closest(".params-pane")) {
        updateScaleAdvisor(state.activeMethod);
      }
    });

    $("ttest-group").addEventListener("change", () => syncGroupLevels($("ttest-group"), $("ttest-g1"), $("ttest-g2")));
    $("ttest-mode").addEventListener("change", (e) => {
      const isPaired = e.target.value === "paired";
      ["ttest-ind-outcome-wrap", "ttest-ind-group-wrap", "ttest-ind-g1-wrap", "ttest-ind-g2-wrap"].forEach((id) => {
        $(id).classList.toggle("hidden", isPaired);
      });
      ["ttest-pair-1-wrap", "ttest-pair-2-wrap"].forEach((id) => {
        $(id).classList.toggle("hidden", !isPaired);
      });
    });

    $("np-group").addEventListener("change", () => syncGroupLevels($("np-group"), $("np-g1"), $("np-g2")));
    $("np-mode").addEventListener("change", (e) => {
      const mode = e.target.value;
      $("np-outcome-wrap").classList.toggle("hidden", mode === "wilcoxon");
      $("np-group-wrap").classList.toggle("hidden", mode === "wilcoxon");
      $("np-g1-wrap").classList.toggle("hidden", mode !== "mann_whitney");
      $("np-g2-wrap").classList.toggle("hidden", mode !== "mann_whitney");
      $("np-pair1-wrap").classList.toggle("hidden", mode !== "wilcoxon");
      $("np-pair2-wrap").classList.toggle("hidden", mode !== "wilcoxon");
      $("np-alt-wrap").classList.toggle("hidden", mode === "kruskal");
      $("np-dunn-wrap").classList.toggle("hidden", mode !== "kruskal");
    });

    $("pearson-mode").addEventListener("change", (e) => {
      const isMatrix = e.target.value === "matrix";
      $("pearson-pair-x-wrap").classList.toggle("hidden", isMatrix);
      $("pearson-pair-y-wrap").classList.toggle("hidden", isMatrix);
      $("pearson-matrix-cols-wrap").classList.toggle("hidden", !isMatrix);
    });

    $("btn-run-desc").addEventListener("click", () => executeSelectedStat("desc", { autoAdvance: true }));
    $("btn-run-ttest").addEventListener("click", () => executeSelectedStat("ttest", { autoAdvance: true }));
    $("btn-run-nonparam").addEventListener("click", () => executeSelectedStat("nonparam", { autoAdvance: true }));
    $("btn-run-anova").addEventListener("click", () => executeSelectedStat("anova", { autoAdvance: true }));
    $("btn-run-chisq").addEventListener("click", () => executeSelectedStat("chisq", { autoAdvance: true }));
    $("btn-run-pearson").addEventListener("click", () => executeSelectedStat("pearson", { autoAdvance: true }));
    $("btn-run-km").addEventListener("click", () => executeSelectedStat("km", { autoAdvance: true }));
    $("btn-run-cox").addEventListener("click", () => executeSelectedStat("cox", { autoAdvance: true }));

    // Plot Studio Controls (24 Seaborn Plotters + Barplot Advanced + KM)
    $("plot-type-select").addEventListener("change", (e) => {
      setPlotChartModeUI(e.target.value);
      renderPlot();
    });

    $("plot-x").addEventListener("change", () => {
      if (state.activeChart === "barplot") syncBarOrderAndSigUI();
    });

    function autoDetectEventVal(eventSelectEl, valInputEl) {
      if (!state.summary || !eventSelectEl || !valInputEl) return;
      const colInfo = state.summary.schema.find((c) => c.name === eventSelectEl.value);
      if (!colInfo) return;
      const vals = (colInfo.categories && colInfo.categories.length > 0 ? colInfo.categories : (colInfo.examples || []).map(String));
      if (vals.length === 0) return;
      if (vals.some((v) => v === "1" || v === "1.0")) {
        valInputEl.value = "1";
        return;
      }
      const eventKeywords = ["dead", "deceased", "1:deceased", "yes", "true", "event", "死亡"];
      const matched = vals.find((v) => eventKeywords.includes(String(v).trim().toLowerCase()));
      if (matched) valInputEl.value = matched;
    }
    $("km-event").addEventListener("change", () => autoDetectEventVal($("km-event"), $("km-event-val")));
    $("cox-event").addEventListener("change", () => autoDetectEventVal($("cox-event"), $("cox-event-val")));

    $("btn-add-sig").addEventListener("click", () => {
      const a = $("sig-group-a").value;
      const b = $("sig-group-b").value;
      const symbol = $("sig-symbol").value;
      if (!a || !b || a === b) {
        showToast("請選擇兩個不同的組別（Group A 與 Group B）。", "warn");
        return;
      }
      state.barBrackets.push({ a, b, symbol });
      renderSigBracketsList();
      updatePlotCaption();
      renderPlot();
    });

    $("btn-clear-sig").addEventListener("click", () => {
      state.barBrackets = [];
      renderSigBracketsList();
      updatePlotCaption();
      renderPlot();
    });

    // Slider value readouts
    const sliderBindings = [
      ["bar-capsize", "val-bar-capsize", (v) => Number(v).toFixed(2)],
      ["bar-err-lw", "val-bar-err-lw", (v) => Number(v).toFixed(1)],
      ["bar-width", "val-bar-width", (v) => Number(v).toFixed(2)],
      ["box-width", "val-box-width", (v) => Number(v).toFixed(2)],
      ["scatter-size", "val-scatter-size", (v) => `${v}`],
      ["scatter-alpha", "val-scatter-alpha", (v) => Number(v).toFixed(2)],
      ["font-title", "val-font-title", (v) => `${v} pt`],
      ["font-label", "val-font-label", (v) => `${v} pt`],
      ["font-tick", "val-font-tick", (v) => `${v} pt`],
      ["font-legend", "val-font-legend", (v) => `${v} pt`],
    ];
    sliderBindings.forEach(([inputId, valId, formatter]) => {
      const inp = $(inputId);
      inp.addEventListener("input", () => {
        $(valId).textContent = formatter(inp.value);
        schedulePlotRender();
      });
    });

    $("plot-palette").addEventListener("change", () => {
      updatePaletteSwatch();
      schedulePlotRender();
    });

    // Live auto-render for all other plot controls
    const plotControlIds = [
      "plot-x", "plot-y", "plot-hue",
      "box-points", "box-mean", "box-notch",
      "scatter-reg", "scatter-annot",
      "bar-estimator", "bar-errorbar", "bar-fill", "bar-hatch", "bar-points", "bar-values",
      "hist-bins", "hist-kde", "kde-fill",
      "heatmap-cmap", "heatmap-annot",
      "multi-kind", "pair-corner",
      "plot-km-event-val", "plot-km-ci", "plot-km-censor", "plot-km-risk",
      "plot-style", "plot-legend-pos", "plot-despine", "plot-ygrid",
      "plot-font-family",
      "plot-title", "plot-xlabel", "plot-ylabel",
      "plot-ymin", "plot-ymax", "plot-ystep",
      "plot-xmin", "plot-xmax", "plot-xstep", "plot-xrot",
      "plot-width", "plot-height", "plot-dpi",
    ];
    plotControlIds.forEach((id) => {
      const el = $(id);
      const evt = el.tagName === "INPUT" && (el.type === "text" || el.type === "number") ? "input" : "change";
      el.addEventListener(evt, schedulePlotRender);
    });

    $("btn-reset-axes").addEventListener("click", () => {
      ["plot-xmin", "plot-xmax", "plot-xstep", "plot-ymin", "plot-ymax", "plot-ystep"].forEach((id) => {
        $(id).value = "";
      });
      $("plot-xrot").value = "0";
      renderPlot();
    });

    $("btn-render-plot").addEventListener("click", renderPlot);
    $("btn-download-png").addEventListener("click", () => downloadPlot("png"));
    $("btn-download-svg").addEventListener("click", () => downloadPlot("svg"));

    // Keyboard shortcuts: Enter -> next step; Home / ArrowLeft -> previous step; PageDown / ArrowDown -> scroll down
    const TAB_ORDER = ["data", "stats", "plot", "dashboard"];
    document.addEventListener("keydown", (e) => {
      if (e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return;
      const el = e.target;
      const tag = el && el.tagName ? el.tagName.toUpperCase() : "";
      if (el && el.isContentEditable) return;

      if (e.key === "PageDown" || e.key === "ArrowDown") {
        if (tag === "TEXTAREA" || tag === "SELECT") return;
        if (tag === "INPUT" && !["checkbox", "radio", "button", "submit"].includes((el.type || "").toLowerCase())) return;
        e.preventDefault();
        const delta = e.key === "PageDown" ? Math.round(window.innerHeight * 0.78) : 220;
        window.scrollBy({ top: delta, behavior: "smooth" });
        return;
      }

      if (e.key === "PageUp" || e.key === "ArrowUp") {
        if (tag === "TEXTAREA" || tag === "SELECT") return;
        if (tag === "INPUT" && !["checkbox", "radio", "button", "submit"].includes((el.type || "").toLowerCase())) return;
        e.preventDefault();
        const delta = e.key === "PageUp" ? Math.round(window.innerHeight * 0.78) : 220;
        window.scrollBy({ top: -delta, behavior: "smooth" });
        return;
      }

      if (e.key === "Home" || e.key === "ArrowLeft") {
        if (tag === "TEXTAREA" || tag === "SELECT") return;
        if (tag === "INPUT" && !["checkbox", "radio", "button", "submit"].includes((el.type || "").toLowerCase())) return;
        const curIdx = TAB_ORDER.indexOf(state.activeTab);
        if (curIdx > 0) {
          e.preventDefault();
          switchPrimaryTab(TAB_ORDER[curIdx - 1]);
        }
        return;
      }

      if (e.key !== "Enter" && e.key !== "ArrowRight" && e.key !== "End") return;
      if ((e.key === "ArrowRight" || e.key === "End") && (tag === "SELECT" || (tag === "INPUT" && (el.type || "").toLowerCase() === "range"))) return;
      if (tag === "TEXTAREA" || tag === "A") return;
      if (tag === "INPUT" && !["checkbox", "radio", "range", "button", "submit"].includes((el.type || "").toLowerCase())) return;
      if (el && el.id === "dropzone") return;

      if (state.activeTab === "data" && !$("step1-next-bar").classList.contains("hidden")) {
        e.preventDefault();
        $("btn-confirm-step1").click();
      } else if (state.activeTab === "stats" && !$("step2-next-bar").classList.contains("hidden")) {
        e.preventDefault();
        $("btn-confirm-step2").click();
      } else if (state.activeTab === "plot") {
        e.preventDefault();
        $("btn-confirm-step3").click();
      }
    });

    updatePaletteSwatch();
  }

  // ==================== Boot ====================
  document.addEventListener("DOMContentLoaded", () => {
    bindEvents();
    initPyodide();
  });
})();
