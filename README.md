# BioStat Studio — 純前端生物統計分析與可投稿級繪圖平台

**BioStat Studio** 是一款完全不依賴後端伺服器的純前端生物統計分析網頁工具，可直接部署至 **GitHub Pages**。系統透過 **Pyodide** 在瀏覽器端執行原生 Python 科學計算套件（`pandas`、`scipy`、`matplotlib`、`seaborn`），確保研究資料 100% 留在使用者本機瀏覽器中運算，保障隱私與資料安全。

## 主要功能

1. **資料上傳與清理**
   - 支援上傳 `.csv`（自動辨識 UTF-8 / Big5 編碼）與 Excel `.xlsx` / `.xls`（透過 SheetJS 支援多工作表切換）。
   - 內建臨床試驗範例資料（`sample_clinical_trial.csv`，N = 120，包含刻意設計的缺失值）可供一鍵測試。
   - 自動辨識數值（Numeric）與類別（Categorical）欄位，並支援手動切換型別。
   - 缺失值處理：支援刪除含缺失值列（Listwise Deletion）、智慧填補（數值中位數／類別眾數）、平均數／中位數／眾數／自訂常數填補、一鍵還原原始資料，以及匯出清理後 CSV。

2. **標準統計分析（計算邏輯與 R / SPSS / GraphPad Prism 一致）**
   - **描述統計**：N、缺失數、Mean ± SD（`ddof=1`）、SE、95% CI（t 分佈）、Median [Q1, Q3]、IQR、Min–Max、偏態（無偏）、峰態（無偏），支援依類別分組統計與類別頻次表。
   - **Welch t-test**：異質變異數雙獨立樣本檢定（精確 Welch-Satterthwaite 自由度）、平均數差與 95% CI、Cohen's d / Hedges' g 效果量，並附 Levene / Brown-Forsythe 變異數同質性參考。
   - **One-way ANOVA**：完整變異數分析表（SS、df、MS、F、p）、$\eta^2$ 與 $\omega^2$ 效果量、Levene 檢定與 Welch's ANOVA 參考，以及 **Tukey HSD** 事後多重比較。
   - **卡方檢定**：交叉列聯表（觀測值、期望值、列百分比）、Pearson $\chi^2$、Cramér's V、Cochran 條件檢查（期望次數 < 5 警示）；針對 2×2 列聯表同步提供 **Yates 連續性校正**與 **Fisher 精確檢定**（含 Odds Ratio）。
   - **Pearson 相關分析**：支援雙變數精確檢定（$r$、$R^2$、$t$、$df$、$p$、Fisher z 轉換 95% CI 與 OLS 迴歸方程式），以及多變數相關係數與 $p$ 值熱度矩陣。

3. **可投稿級繪圖（Seaborn / Matplotlib）**
   - 支援 **盒鬚圖（Box Plot）**、**散佈圖（Scatter Plot，含線性迴歸與 95% CI / Pearson 標註）** 與 **長條圖（Bar Plot，支援 SD / SE / 95% CI 誤差棒）**。
   - 即時參數調整面板：期刊配色（Nature NPG、Science AAAS、Lancet、NEJM、Okabe-Ito 色盲友善、Viridis、Grayscale 等）、字型與各層級字級（標題／軸標籤／刻度／圖例）、X/Y 軸範圍與刻度間距、X 軸標籤旋轉、尺寸與 DPI。
   - 支援匯出 **高解析度 PNG（300 / 600 DPI）** 與 **可編輯文字向量 SVG（`svg.fonttype = 'none'`）**。

## 部署到 GitHub Pages

1. 將本資料夾所有檔案推送至 GitHub Repository。
2. 前往 Repository 的 **Settings → Pages**。
3. 在 **Source** 選擇 **Deploy from a branch**，選取 `main` 分支與 `/ (root)` 資料夾並儲存。
4. 等待數十秒即可透過 `https://<your-username>.github.io/<repo-name>/` 開始使用。

## 本機預覽

由於瀏覽器安全限制（WebAssembly 與 `fetch` 需透過 HTTP 協定載入），本機測試請於本目錄執行任一靜態伺服器，例如：

```bash
python -m http.server 8000
```

再於瀏覽器開啟 `http://localhost:8000`。
