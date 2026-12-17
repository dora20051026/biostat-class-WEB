/* ============================================================
   BioStat Studio — Pure-JS Interactive Chart.js Dashboard
   Works instantaneously without waiting for Pyodide.
   ============================================================ */

(function () {
  "use strict";

  const CHART_COLORS = [
    "#0f766e", "#0284c7", "#4f46e5", "#d97706",
    "#e11d48", "#059669", "#7c3aed", "#ea580c",
    "#0d9488", "#2563eb", "#9333ea", "#64748b",
  ];

  // Built-in Traditional Chinese sample CSV with Dates, Categories, and Amounts
  const DASHBOARD_SAMPLE_CSV = [
    "日期,類別,項目,金額,數量",
    "2026-01-05,檢驗耗材,血液生化試劑組,18500,10",
    "2026-01-08,藥品採購,抗發炎標靶藥物 A,42000,15",
    "2026-01-12,設備維護,離心機年度校正,12800,1",
    "2026-01-18,臨床試驗,受試者追蹤補助,24500,12",
    "2026-01-25,藥品採購,標準對照組用藥,16200,20",
    "2026-02-02,檢驗耗材,CRP ELISA 檢測試劑,22400,8",
    "2026-02-09,臨床試驗,門診抽血檢驗費,15600,18",
    "2026-02-14,藥品採購,抗發炎標靶藥物 B,56800,16",
    "2026-02-20,統計分析,生統顧問與授權費,19000,1",
    "2026-02-26,設備維護,超低溫冷凍櫃保養,14500,1",
    "2026-03-04,檢驗耗材,IL-6 免疫分析盤,28900,6",
    "2026-03-11,藥品採購,抗發炎標靶藥物 B,61500,18",
    "2026-03-17,臨床試驗,影像學追蹤檢查,33000,11",
    "2026-03-22,統計分析,期刊投稿潤稿與版面費,21500,1",
    "2026-03-29,檢驗耗材,無菌採血管與耗材,9800,40",
    "2026-04-03,藥品採購,抗發炎標靶藥物 A,45500,16",
    "2026-04-10,臨床試驗,受試者追蹤補助,27200,14",
    "2026-04-16,設備維護,微盤判讀儀光學校正,16800,1",
    "2026-04-23,藥品採購,抗發炎標靶藥物 B,64200,19",
    "2026-04-28,檢驗耗材,HbA1c 糖化血色素試劑,19400,12",
  ].join("\n");

  const dash = {
    rows: [],
    columns: [],
    numericCols: [],
    categoricalCols: [],
    dateCols: [],
    datasetName: "",
    charts: {
      trend: null,
      bar: null,
      pie: null,
    },
  };

  const $ = (id) => document.getElementById(id);

  // ==================== Pure-JS CSV Parser ====================
  function parseCsv(text) {
    const clean = text.replace(/^\uFEFF/, "");
    const records = [];
    let row = [];
    let field = "";
    let inQuotes = false;

    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      if (inQuotes) {
        if (ch === '"') {
          if (clean[i + 1] === '"') {
            field += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === ",") {
          row.push(field.trim());
          field = "";
        } else if (ch === "\r" || ch === "\n") {
          if (ch === "\r" && clean[i + 1] === "\n") i++;
          row.push(field.trim());
          if (row.some((v) => v !== "")) records.push(row);
          row = [];
          field = "";
        } else {
          field += ch;
        }
      }
    }
    row.push(field.trim());
    if (row.some((v) => v !== "")) records.push(row);
    if (records.length < 2) return { columns: [], rows: [] };

    const columns = records[0].map((c, idx) => c || `Col_${idx + 1}`);
    const rows = records.slice(1).map((r) => {
      const obj = {};
      columns.forEach((col, idx) => {
        obj[col] = r[idx] !== undefined ? r[idx] : "";
      });
      return obj;
    });
    return { columns, rows };
  }

  function normalizeDateStr(val) {
    if (!val) return null;
    const s = String(val).trim();
    // Match YYYY-MM-DD or YYYY/MM/DD
    const m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (!m) return null;
    const yyyy = m[1];
    const mm = m[2].padStart(2, "0");
    const dd = m[3].padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  }

  function detectColumns(columns, rows) {
    const numericCols = [];
    const dateCols = [];
    const categoricalCols = [];

    columns.forEach((col) => {
      const nonEmpty = rows.map((r) => r[col]).filter((v) => v !== "" && v !== null && v !== undefined);
      if (nonEmpty.length === 0) {
        categoricalCols.push(col);
        return;
      }

      const dateCount = nonEmpty.filter((v) => normalizeDateStr(v) !== null).length;
      if (dateCount / nonEmpty.length >= 0.8) {
        dateCols.push(col);
        return;
      }

      const numCount = nonEmpty.filter((v) => {
        const cleaned = String(v).replace(/,/g, "");
        return cleaned !== "" && !Number.isNaN(Number(cleaned)) && Number.isFinite(Number(cleaned));
      }).length;
      if (numCount / nonEmpty.length >= 0.85) {
        numericCols.push(col);
      } else {
        categoricalCols.push(col);
      }
    });

    return { numericCols, dateCols, categoricalCols };
  }

  function toNum(val) {
    if (val === "" || val === null || val === undefined) return NaN;
    const n = Number(String(val).replace(/,/g, ""));
    return Number.isFinite(n) ? n : NaN;
  }

  function fmtVal(n, digits = 0) {
    if (n === null || n === undefined || Number.isNaN(n)) return "—";
    return Number(n).toLocaleString("zh-TW", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  }

  function fillDashSelect(el, items, { emptyLabel = null, preferred = null } = {}) {
    el.innerHTML = "";
    if (emptyLabel !== null) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = emptyLabel;
      el.appendChild(opt);
    }
    items.forEach((item) => {
      const opt = document.createElement("option");
      opt.value = item;
      opt.textContent = item;
      el.appendChild(opt);
    });
    if (preferred && items.includes(preferred)) {
      el.value = preferred;
    } else if (emptyLabel === null && items.length > 0) {
      el.value = items[0];
    }
  }

  // ==================== Load Data into Dashboard ====================
  function loadCsvText(csvText, filename = "dataset.csv") {
    const { columns, rows } = parseCsv(csvText);
    if (rows.length === 0) return;

    dash.columns = columns;
    dash.rows = rows;
    dash.datasetName = filename;

    const detected = detectColumns(columns, rows);
    dash.numericCols = detected.numericCols;
    dash.dateCols = detected.dateCols;
    dash.categoricalCols = detected.categoricalCols;

    // Pick smart defaults
    const prefMetric =
      dash.numericCols.find((c) => /金額|amount|price|cost|total|revenue|sales|crp|bp/i.test(c)) ||
      dash.numericCols[0] ||
      "";
    const prefCat =
      dash.categoricalCols.find((c) => /類別|category|type|group|treatment|dept|部門/i.test(c)) ||
      dash.categoricalCols.find((c) => {
        const uniq = new Set(rows.map((r) => r[c]).filter(Boolean));
        return uniq.size >= 2 && uniq.size <= 30;
      }) ||
      dash.categoricalCols[0] ||
      "";
    const prefDate = dash.dateCols[0] || "";

    fillDashSelect($("dash-metric-col"), dash.numericCols, { preferred: prefMetric });
    fillDashSelect($("dash-cat-col"), dash.categoricalCols, { emptyLabel: "無類別欄位", preferred: prefCat });
    fillDashSelect($("dash-date-col"), dash.dateCols, { emptyLabel: "無日期欄位（依紀錄順序）", preferred: prefDate });

    syncCategoryFilterOptions();
    syncDateBounds();
    $("dash-subtitle").textContent = `目前資料：${filename}（共 ${rows.length} 筆）· 所有篩選與圖表於瀏覽器即時同步`;

    renderDashboard();
  }

  function syncCategoryFilterOptions() {
    const catCol = $("dash-cat-col").value;
    const sel = $("dash-cat-filter");
    sel.innerHTML = `<option value="__ALL__">全部類別</option>`;
    if (!catCol) return;

    const cats = Array.from(new Set(dash.rows.map((r) => r[catCol]).filter((v) => v !== ""))).sort();
    cats.forEach((c) => {
      const opt = document.createElement("option");
      opt.value = c;
      opt.textContent = c;
      sel.appendChild(opt);
    });
  }

  function syncDateBounds() {
    const dateCol = $("dash-date-col").value;
    const startEl = $("dash-date-start");
    const endEl = $("dash-date-end");
    if (!dateCol) {
      startEl.value = "";
      endEl.value = "";
      startEl.disabled = true;
      endEl.disabled = true;
      return;
    }
    startEl.disabled = false;
    endEl.disabled = false;
    const dates = dash.rows.map((r) => normalizeDateStr(r[dateCol])).filter(Boolean).sort();
    if (dates.length > 0) {
      startEl.min = dates[0];
      startEl.max = dates[dates.length - 1];
      endEl.min = dates[0];
      endEl.max = dates[dates.length - 1];
      startEl.value = dates[0];
      endEl.value = dates[dates.length - 1];
    }
  }

  // ==================== Filtering & Aggregation ====================
  function getFilteredRows() {
    const catCol = $("dash-cat-col").value;
    const catVal = $("dash-cat-filter").value;
    const dateCol = $("dash-date-col").value;
    const dateStart = $("dash-date-start").value;
    const dateEnd = $("dash-date-end").value;

    return dash.rows.filter((r) => {
      if (catCol && catVal && catVal !== "__ALL__") {
        if (String(r[catCol]) !== catVal) return false;
      }
      if (dateCol && (dateStart || dateEnd)) {
        const d = normalizeDateStr(r[dateCol]);
        if (!d) return false;
        if (dateStart && d < dateStart) return false;
        if (dateEnd && d > dateEnd) return false;
      }
      return true;
    });
  }

  function renderDashboard() {
    if (dash.rows.length === 0) return;

    const metricCol = $("dash-metric-col").value;
    const catCol = $("dash-cat-col").value;
    const dateCol = $("dash-date-col").value;
    const filtered = getFilteredRows();

    // 1. Compute 4 KPI Cards
    const validPairs = [];
    filtered.forEach((r, idx) => {
      const val = metricCol ? toNum(r[metricCol]) : NaN;
      if (!Number.isNaN(val)) {
        validPairs.push({ row: r, val, idx });
      }
    });

    const totalCount = filtered.length;
    const sumVal = validPairs.reduce((acc, p) => acc + p.val, 0);
    const avgVal = validPairs.length > 0 ? sumVal / validPairs.length : NaN;
    let maxItem = null;
    validPairs.forEach((p) => {
      if (!maxItem || p.val > maxItem.val) maxItem = p;
    });

    const isIntLike = validPairs.length > 0 && validPairs.every((p) => Number.isInteger(p.val));
    const digits = isIntLike ? 0 : 2;

    $("dash-kpi-count").textContent = fmtVal(totalCount, 0);
    $("dash-kpi-count-sub").textContent = `原始 ${dash.rows.length} 筆中的篩選結果`;

    $("dash-kpi-sum-label").textContent = metricCol ? `總和（${metricCol}）` : "總金額";
    $("dash-kpi-sum").textContent = validPairs.length > 0 ? fmtVal(sumVal, digits) : "—";

    $("dash-kpi-avg").textContent = validPairs.length > 0 ? fmtVal(avgVal, 2) : "—";
    $("dash-kpi-avg-sub").textContent = metricCol ? `${metricCol} 單筆平均` : "單筆平均數值";

    if (maxItem) {
      $("dash-kpi-max").textContent = fmtVal(maxItem.val, digits);
      const hintParts = [];
      if (catCol && maxItem.row[catCol]) hintParts.push(maxItem.row[catCol]);
      if (dateCol && maxItem.row[dateCol]) hintParts.push(maxItem.row[dateCol]);
      else {
        const idCol = dash.columns.find((c) => /項目|名稱|id|patient/i.test(c));
        if (idCol && maxItem.row[idCol]) hintParts.push(maxItem.row[idCol]);
      }
      $("dash-kpi-max-sub").textContent = hintParts.length > 0 ? hintParts.join(" · ") : `第 ${maxItem.idx + 1} 筆`;
    } else {
      $("dash-kpi-max").textContent = "—";
      $("dash-kpi-max-sub").textContent = "無有效數值";
    }

    // 2. Render 3 Chart.js Charts
    if (typeof window.Chart === "undefined") return;
    renderTrendChart(validPairs, metricCol, dateCol);
    renderCategoryCharts(validPairs, metricCol, catCol);
  }

  function renderTrendChart(validPairs, metricCol, dateCol) {
    const ctx = $("chart-trend").getContext("2d");
    let labels = [];
    let values = [];

    if (dateCol) {
      const grouped = new Map();
      validPairs.forEach(({ row, val }) => {
        const d = normalizeDateStr(row[dateCol]) || "未知日期";
        grouped.set(d, (grouped.get(d) || 0) + val);
      });
      const sortedKeys = Array.from(grouped.keys()).sort();
      labels = sortedKeys;
      values = sortedKeys.map((k) => grouped.get(k));
      $("dash-trend-sub").textContent = `依「${dateCol}」彙總 ${metricCol} 變化趨勢`;
    } else {
      labels = validPairs.map((p, i) => `#${i + 1}`);
      values = validPairs.map((p) => p.val);
      $("dash-trend-sub").textContent = `無日期欄位，依觀測順序顯示 ${metricCol} 分佈`;
    }

    if (dash.charts.trend) dash.charts.trend.destroy();
    dash.charts.trend = new window.Chart(ctx, {
      type: "line",
      data: {
        labels,
        datasets: [
          {
            label: metricCol || "數值",
            data: values,
            borderColor: "#0f766e",
            backgroundColor: "rgba(15, 118, 110, 0.12)",
            borderWidth: 2.5,
            pointRadius: values.length > 50 ? 1.5 : 4,
            pointHoverRadius: 6,
            pointBackgroundColor: "#0f766e",
            fill: true,
            tension: 0.25,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: (c) => `${metricCol}: ${fmtVal(c.parsed.y, 2)}`,
            },
          },
        },
        scales: {
          x: { grid: { display: false } },
          y: {
            beginAtZero: false,
            grid: { color: "#e2e8f0" },
          },
        },
      },
    });
  }

  function renderCategoryCharts(validPairs, metricCol, catCol) {
    const grouped = new Map();
    if (catCol) {
      validPairs.forEach(({ row, val }) => {
        const k = row[catCol] || "未分類";
        if (!grouped.has(k)) grouped.set(k, { sum: 0, count: 0 });
        const entry = grouped.get(k);
        entry.sum += val;
        entry.count += 1;
      });
    } else {
      const total = validPairs.reduce((a, b) => a + b.val, 0);
      grouped.set("全部資料", { sum: total, count: validPairs.length });
    }

    const entries = Array.from(grouped.entries()).sort((a, b) => b[1].sum - a[1].sum);
    const labels = entries.map((e) => e[0]);
    const sums = entries.map((e) => e[1].sum);
    const counts = entries.map((e) => e[1].count);
    const colors = labels.map((_, i) => CHART_COLORS[i % CHART_COLORS.length]);
    const grandSum = sums.reduce((a, b) => a + b, 0);

    // Bar Chart
    const barCtx = $("chart-category-bar").getContext("2d");
    $("dash-bar-sub").textContent = catCol ? `依「${catCol}」比較 ${metricCol} 總和` : "全體資料總和";
    if (dash.charts.bar) dash.charts.bar.destroy();
    dash.charts.bar = new window.Chart(barCtx, {
      type: "bar",
      data: {
        labels,
        datasets: [
          {
            label: `${metricCol} 總和`,
            data: sums,
            backgroundColor: colors,
            borderRadius: 6,
            maxBarThickness: 54,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: (c) => {
                const idx = c.dataIndex;
                return `${metricCol} 總和: ${fmtVal(sums[idx], 2)}（${counts[idx]} 筆）`;
              },
            },
          },
        },
        scales: {
          x: { grid: { display: false } },
          y: { beginAtZero: true, grid: { color: "#e2e8f0" } },
        },
      },
    });

    // Pie / Doughnut Chart
    const pieCtx = $("chart-pie").getContext("2d");
    $("dash-pie-sub").textContent = catCol ? `各「${catCol}」佔 ${metricCol} 總和之比例` : "佔比分佈";
    if (dash.charts.pie) dash.charts.pie.destroy();
    dash.charts.pie = new window.Chart(pieCtx, {
      type: "doughnut",
      data: {
        labels,
        datasets: [
          {
            data: sums,
            backgroundColor: colors,
            borderWidth: 2,
            borderColor: "#ffffff",
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: "52%",
        plugins: {
          legend: {
            position: "right",
            labels: { boxWidth: 12, padding: 14, font: { size: 12 } },
          },
          tooltip: {
            callbacks: {
              label: (c) => {
                const v = c.parsed;
                const pct = grandSum > 0 ? ((v / grandSum) * 100).toFixed(1) : "0.0";
                return `${c.label}: ${fmtVal(v, 2)} (${pct}%)`;
              },
            },
          },
        },
      },
    });
  }

  // ==================== File Upload & Events ====================
  function decodeFileText(file) {
    return file.arrayBuffer().then((buf) => {
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(buf);
      } catch (_e) {
        try {
          return new TextDecoder("big5").decode(buf);
        } catch (_e2) {
          return new TextDecoder("utf-8").decode(buf);
        }
      }
    });
  }

  function bindDashboardEvents() {
    const fileInp = $("dash-file-input");
    $("btn-dash-upload").addEventListener("click", () => fileInp.click());
    fileInp.addEventListener("change", async (e) => {
      const files = e.target.files ? Array.from(e.target.files) : [];
      if (files.length === 0) return;

      if (files.length === 1) {
        const text = await decodeFileText(files[0]);
        loadCsvText(text, files[0].name);
        if (typeof window.BioStatSyncCsv === "function") {
          window.BioStatSyncCsv(text, files[0].name);
        }
      } else {
        // Combine multiple CSVs for Dashboard view
        let mergedCols = [];
        let mergedRows = [];
        for (const f of files) {
          const text = await decodeFileText(f);
          const parsed = parseCsv(text);
          if (parsed.rows.length > 0) {
            if (mergedCols.length === 0) mergedCols = parsed.columns;
            else {
              parsed.columns.forEach((c) => {
                if (!mergedCols.includes(c)) mergedCols.push(c);
              });
            }
            mergedRows = mergedRows.concat(parsed.rows);
          }
        }
        if (mergedRows.length > 0) {
          const csvLines = [mergedCols.join(",")].concat(
            mergedRows.map((r) =>
              mergedCols.map((c) => {
                const v = r[c] !== undefined ? String(r[c]) : "";
                return v.includes(",") || v.includes('"') ? `"${v.replace(/"/g, '""')}"` : v;
              }).join(",")
            )
          );
          const mergedCsv = csvLines.join("\n");
          const label = `合併 ${files.length} 個 CSV 檔`;
          loadCsvText(mergedCsv, label);
          if (typeof window.BioStatSyncCsv === "function") {
            window.BioStatSyncCsv(mergedCsv, label);
          }
        }
      }
      e.target.value = "";
    });

    $("btn-dash-sample").addEventListener("click", () => {
      loadCsvText(DASHBOARD_SAMPLE_CSV, "medical_expenses_sample.csv");
      if (typeof window.BioStatSyncCsv === "function") {
        window.BioStatSyncCsv(DASHBOARD_SAMPLE_CSV, "medical_expenses_sample.csv");
      }
    });

    $("btn-dash-reset").addEventListener("click", () => {
      $("dash-cat-filter").value = "__ALL__";
      syncDateBounds();
      renderDashboard();
    });

    $("dash-metric-col").addEventListener("change", renderDashboard);
    $("dash-cat-col").addEventListener("change", () => {
      syncCategoryFilterOptions();
      renderDashboard();
    });
    $("dash-cat-filter").addEventListener("change", renderDashboard);
    $("dash-date-col").addEventListener("change", () => {
      syncDateBounds();
      renderDashboard();
    });
    $("dash-date-start").addEventListener("change", renderDashboard);
    $("dash-date-end").addEventListener("change", renderDashboard);

    // Load default Dashboard sample right away so Tab 4 is immediately ready!
    loadCsvText(DASHBOARD_SAMPLE_CSV, "medical_expenses_sample.csv");
  }

  window.DashboardBridge = {
    loadCsvText,
    refresh: renderDashboard,
  };

  document.addEventListener("DOMContentLoaded", bindDashboardEvents);
})();
