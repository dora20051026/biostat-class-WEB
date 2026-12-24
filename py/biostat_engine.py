"""
BioStat Studio — Client-Side Biostatistics & Publication Plotting Engine
Runs completely in the browser inside Pyodide (pandas, scipy, matplotlib, seaborn).
"""

import io
import json
import math
import base64
import warnings

import numpy as np
import pandas as pd
from scipy import stats

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import matplotlib.ticker as ticker
from matplotlib import font_manager
import seaborn as sns

warnings.filterwarnings("ignore", category=FutureWarning)
warnings.filterwarnings("ignore", category=UserWarning)

# ============================================================
# Global Workspace State
# ============================================================
_RAW_DF = None
_DF = None
_RAW_TYPES = {}
_COL_TYPES = {}
_RAW_SCALES = {}
_COL_SCALES = {}
_CJK_FONT_NAME = None

# Journal & Colorblind-Safe Palettes
CUSTOM_PALETTES = {
    "impressionist": ["#BDD2DF", "#C4D6C6", "#F1E3C3", "#E7B9AC", "#9AB8CA", "#A2BEAA", "#E4CE9F", "#D89E8E"],
    "npg": ["#E64B35", "#4DBBD5", "#00A087", "#3C5488", "#F39B7F", "#8491B4", "#91D1C2", "#DC0000"],
    "aaas": ["#3B4992", "#EE0000", "#008B45", "#631879", "#008280", "#BB0021", "#5F559B", "#A20056"],
    "lancet": ["#00468B", "#ED0000", "#42B540", "#0099B4", "#925E9F", "#FDAF91", "#AD002A", "#ADB6B6"],
    "nejm": ["#BC3C29", "#0072B5", "#E18727", "#20854E", "#7876B1", "#6F99AD", "#FFDC91", "#EE4C97"],
    "okabe_ito": ["#0072B2", "#E69F00", "#009E73", "#D55E00", "#CC79A7", "#56B4E9", "#F0E442", "#000000"],
    "grayscale": ["#1E293B", "#475569", "#64748B", "#94A3B8", "#CBD5E1", "#334155", "#0F172A", "#E2E8F0"],
}


def _safe_val(v):
    """Convert numpy/pandas scalars to JSON-safe Python primitives."""
    if v is None:
        return None
    if isinstance(v, (bool, np.bool_)):
        return bool(v)
    if isinstance(v, (int, np.integer)):
        return int(v)
    if isinstance(v, (float, np.floating)):
        if math.isnan(v) or math.isinf(v):
            return None
        return float(v)
    if pd.isna(v):
        return None
    return str(v)


def _to_json(obj):
    """Recursively sanitize and serialize object to JSON string."""
    def _walk(x):
        if isinstance(x, dict):
            return {str(k): _walk(v) for k, v in x.items()}
        if isinstance(x, (list, tuple)):
            return [_walk(v) for v in x]
        return _safe_val(x)
    return json.dumps(_walk(obj), ensure_ascii=False)


def _fmt_p(p):
    if p is None or (isinstance(p, float) and (math.isnan(p) or math.isinf(p))):
        return "NA"
    if p < 0.0001:
        return "< 0.0001"
    if p < 0.001:
        return "< 0.001"
    return f"{p:.4f}"


def _sig_stars(p):
    if p is None or (isinstance(p, float) and math.isnan(p)):
        return ""
    if p < 0.001:
        return "***"
    if p < 0.01:
        return "**"
    if p < 0.05:
        return "*"
    return "ns"


# ============================================================
# Font Support (Optional CJK Font Registration)
# ============================================================
def register_cjk_font_bytes(font_bytes, filename="NotoSansTC.ttf"):
    """Register a downloaded TTF/OTF font in matplotlib for CJK labels."""
    global _CJK_FONT_NAME
    path = f"/tmp/{filename}"
    with open(path, "wb") as f:
        f.write(bytes(font_bytes))
    font_manager.fontManager.addfont(path)
    prop = font_manager.FontProperties(fname=path)
    _CJK_FONT_NAME = prop.get_name()
    return _CJK_FONT_NAME


# ============================================================
# 1. Data Loading, Auto-Typing, and Cleaning
# ============================================================
def _infer_column_types(df):
    col_types = {}
    for col in df.columns:
        s = df[col]
        if pd.api.types.is_bool_dtype(s):
            col_types[col] = "categorical"
        elif pd.api.types.is_numeric_dtype(s):
            col_types[col] = "numeric"
        else:
            non_null = s.dropna()
            if len(non_null) == 0:
                col_types[col] = "categorical"
            else:
                coerced = pd.to_numeric(non_null, errors="coerce")
                ratio = coerced.notna().mean()
                if ratio >= 0.95:
                    df[col] = pd.to_numeric(s, errors="coerce")
                    col_types[col] = "numeric"
                else:
                    col_types[col] = "categorical"
    return col_types


def _infer_column_scales(df, col_types):
    """Infer 4-level biostatistical measurement scales: continuous, ordinal, nominal, id."""
    import re
    scales = {}
    id_name_re = re.compile(r"(^id$|_id$|^id_|patient_?id|subject_?id|case_?id|sample_?id|record_?id|^mrn$|^source_file$)", re.I)
    ord_name_re = re.compile(r"(stage|grade|score|likert|rank|level|severity|tier|class|ecog|nyha|asa|pain)", re.I)
    ord_token_sets = [
        {"low", "medium", "high"},
        {"low", "moderate", "high"},
        {"mild", "moderate", "severe"},
        {"none", "mild", "moderate", "severe"},
        {"poor", "fair", "good", "excellent"},
        {"i", "ii", "iii", "iv"},
        {"stage i", "stage ii", "stage iii", "stage iv"},
        {"低", "中", "高"},
        {"輕", "中", "重"},
        {"輕微", "中度", "嚴重"},
        {"無", "輕微", "中度", "嚴重"},
    ]

    for col in df.columns:
        ctype = col_types.get(col, "categorical")
        s = df[col]
        non_null = s.dropna()
        n_valid = len(non_null)
        unique_n = int(non_null.nunique()) if n_valid > 0 else 0
        col_clean = str(col).strip()

        if id_name_re.search(col_clean) and (unique_n >= max(3, int(n_valid * 0.7)) or col_clean.lower() == "source_file"):
            scales[col] = "id"
            continue

        if ctype == "categorical" and n_valid >= 15 and unique_n == n_valid:
            scales[col] = "id"
            continue

        if ctype == "numeric":
            is_int_like = False
            if n_valid > 0:
                vals = pd.to_numeric(non_null, errors="coerce").dropna()
                if len(vals) > 0:
                    is_int_like = bool(((vals % 1) == 0).all())
                    vmin, vmax = float(vals.min()), float(vals.max())
                else:
                    vmin, vmax = 0.0, 0.0
            else:
                vmin, vmax = 0.0, 0.0

            if ord_name_re.search(col_clean) and is_int_like and 2 <= unique_n <= 11:
                scales[col] = "ordinal"
            elif is_int_like and 3 <= unique_n <= 7 and 0 <= vmin and vmax <= 10 and not re.search(r"(age|time|day|month|year|dose|weight|height|bmi|bp|sbp|dbp)", col_clean, re.I):
                scales[col] = "ordinal"
            else:
                scales[col] = "continuous"
        else:
            lower_vals = {str(v).strip().lower() for v in non_null.unique()} if n_valid > 0 else set()
            is_ord_tokens = any(len(lower_vals & tset) >= 2 and lower_vals.issubset(tset | {"unknown", "na"}) for tset in ord_token_sets)
            if is_ord_tokens or (ord_name_re.search(col_clean) and 2 <= unique_n <= 10):
                scales[col] = "ordinal"
            else:
                scales[col] = "nominal"

    return scales


def load_csv_text(csv_text):
    """Load CSV string into pandas DataFrame and auto-detect column types & scales."""
    global _RAW_DF, _DF, _RAW_TYPES, _COL_TYPES, _RAW_SCALES, _COL_SCALES

    na_vals = [
        "", "NA", "N/A", "na", "n/a", "NaN", "nan", "null", "NULL", "None", ".",
        "[Not Available]", "[Not Applicable]", "Not Available", "not available",
        "not reported", "Not Reported", "Unknown", "unknown", "--", "-", "#N/A", "#VALUE!"
    ]
    df = pd.read_csv(io.StringIO(csv_text), keep_default_na=True, na_values=na_vals)

    # Clean column names and strip surrounding whitespace in object columns
    df.columns = [str(c).strip() for c in df.columns]
    # Ensure unique column names
    seen = {}
    new_cols = []
    for c in df.columns:
        if c in seen:
            seen[c] += 1
            new_cols.append(f"{c}_{seen[c]}")
        else:
            seen[c] = 0
            new_cols.append(c)
    df.columns = new_cols

    for col in df.columns:
        if df[col].dtype == object:
            df[col] = df[col].map(lambda x: x.strip() if isinstance(x, str) else x)
            df[col] = df[col].replace({"": np.nan})

    col_types = _infer_column_types(df)
    col_scales = _infer_column_scales(df, col_types)

    _RAW_DF = df.copy(deep=True)
    _DF = df.copy(deep=True)
    _RAW_TYPES = dict(col_types)
    _COL_TYPES = dict(col_types)
    _RAW_SCALES = dict(col_scales)
    _COL_SCALES = dict(col_scales)

    return get_dataset_summary()


def merge_csv_datasets(items_json):
    """Vertically concatenate multiple uploaded CSV datasets with a Source_File column."""
    global _RAW_DF, _DF, _RAW_TYPES, _COL_TYPES, _RAW_SCALES, _COL_SCALES
    items = json.loads(items_json) if isinstance(items_json, str) else list(items_json)
    if not items:
        return _to_json({"error": "沒有可合併的資料集。"})

    na_vals = [
        "", "NA", "N/A", "na", "n/a", "NaN", "nan", "null", "NULL", "None", ".",
        "[Not Available]", "[Not Applicable]", "Not Available", "not available",
        "not reported", "Not Reported", "Unknown", "unknown", "--", "-", "#N/A", "#VALUE!"
    ]
    frames = []
    for item in items:
        name = str(item.get("name", "file"))
        csv_text = str(item.get("csv", ""))
        sub_df = pd.read_csv(io.StringIO(csv_text), keep_default_na=True, na_values=na_vals)
        sub_df.columns = [str(c).strip() for c in sub_df.columns]
        for col in sub_df.columns:
            if sub_df[col].dtype == object:
                sub_df[col] = sub_df[col].map(lambda x: x.strip() if isinstance(x, str) else x)
                sub_df[col] = sub_df[col].replace({"": np.nan})
        sub_df.insert(0, "Source_File", name)
        frames.append(sub_df)

    df = pd.concat(frames, ignore_index=True, sort=False)
    col_types = _infer_column_types(df)
    col_scales = _infer_column_scales(df, col_types)

    _RAW_DF = df.copy(deep=True)
    _DF = df.copy(deep=True)
    _RAW_TYPES = dict(col_types)
    _COL_TYPES = dict(col_types)
    _RAW_SCALES = dict(col_scales)
    _COL_SCALES = dict(col_scales)

    return get_dataset_summary()


def clear_dataset():
    """Clear current working DataFrame and reset engine state."""
    global _RAW_DF, _DF, _RAW_TYPES, _COL_TYPES, _RAW_SCALES, _COL_SCALES
    _RAW_DF = None
    _DF = None
    _RAW_TYPES = {}
    _COL_TYPES = {}
    _RAW_SCALES = {}
    _COL_SCALES = {}
    return _to_json({"loaded": False})


def set_column_type(col, new_type):
    """Manually override a column's type between 'numeric' and 'categorical'."""
    global _DF, _COL_TYPES, _COL_SCALES
    if _DF is None or col not in _DF.columns:
        return _to_json({"error": f"找不到欄位：{col}"})

    if new_type == "numeric":
        converted = pd.to_numeric(_DF[col], errors="coerce")
        if converted.notna().sum() == 0 and _DF[col].notna().sum() > 0:
            return _to_json({"error": f"欄位「{col}」不包含可解析的數值內容，無法轉為數值型別。"})
        _DF[col] = converted
        _COL_TYPES[col] = "numeric"
        if _COL_SCALES.get(col) not in ("continuous", "ordinal"):
            _COL_SCALES[col] = "continuous"
    else:
        def _fmt_cat(v):
            if pd.isna(v):
                return np.nan
            if isinstance(v, (float, np.floating)) and v.is_integer():
                return str(int(v))
            return str(v)
        _DF[col] = _DF[col].map(_fmt_cat)
        _COL_TYPES[col] = "categorical"
        if _COL_SCALES.get(col) == "continuous":
            _COL_SCALES[col] = "nominal"

    return get_dataset_summary()


def set_column_scale(col, new_scale):
    """Manually override a column's measurement scale: continuous, ordinal, nominal, or id."""
    global _DF, _COL_TYPES, _COL_SCALES
    if _DF is None or col not in _DF.columns:
        return _to_json({"error": f"找不到欄位：{col}"})
    if new_scale not in ("continuous", "ordinal", "nominal", "id"):
        return _to_json({"error": f"不支援的測量尺度：{new_scale}"})

    if new_scale == "continuous":
        converted = pd.to_numeric(_DF[col], errors="coerce")
        if converted.notna().sum() == 0 and _DF[col].notna().sum() > 0:
            return _to_json({"error": f"欄位「{col}」不包含可解析的數值內容，無法設為連續尺度。"})
        _DF[col] = converted
        _COL_TYPES[col] = "numeric"
        _COL_SCALES[col] = "continuous"
    elif new_scale == "ordinal":
        # Keep numeric if already numeric or cleanly numeric; otherwise keep categorical
        converted = pd.to_numeric(_DF[col], errors="coerce")
        non_null_n = int(_DF[col].notna().sum())
        if non_null_n > 0 and converted.notna().sum() == non_null_n:
            _DF[col] = converted
            _COL_TYPES[col] = "numeric"
        else:
            def _fmt_cat(v):
                if pd.isna(v):
                    return np.nan
                if isinstance(v, (float, np.floating)) and v.is_integer():
                    return str(int(v))
                return str(v)
            _DF[col] = _DF[col].map(_fmt_cat)
            _COL_TYPES[col] = "categorical"
        _COL_SCALES[col] = "ordinal"
    else:
        def _fmt_cat(v):
            if pd.isna(v):
                return np.nan
            if isinstance(v, (float, np.floating)) and v.is_integer():
                return str(int(v))
            return str(v)
        _DF[col] = _DF[col].map(_fmt_cat)
        _COL_TYPES[col] = "categorical"
        _COL_SCALES[col] = new_scale

    return get_dataset_summary()


def get_dataset_summary():
    """Return dataset KPIs, schema details, and category lists."""
    if _DF is None:
        return _to_json({"loaded": False})

    rows, cols = _DF.shape
    total_missing = int(_DF.isna().sum().sum())
    total_cells = rows * cols
    missing_pct = (total_missing / total_cells * 100.0) if total_cells > 0 else 0.0
    complete_rows = int(_DF.dropna().shape[0])

    numeric_cols = [c for c in _DF.columns if _COL_TYPES.get(c) == "numeric"]
    categorical_cols = [c for c in _DF.columns if _COL_TYPES.get(c) == "categorical"]
    continuous_cols = [c for c in _DF.columns if _COL_SCALES.get(c) == "continuous"]
    ordinal_cols = [c for c in _DF.columns if _COL_SCALES.get(c) == "ordinal"]
    nominal_cols = [c for c in _DF.columns if _COL_SCALES.get(c) == "nominal"]
    id_cols = [c for c in _DF.columns if _COL_SCALES.get(c) == "id"]

    schema = []
    for col in _DF.columns:
        s = _DF[col]
        valid_n = int(s.notna().sum())
        miss_n = int(s.isna().sum())
        miss_pct = (miss_n / rows * 100.0) if rows > 0 else 0.0
        unique_n = int(s.nunique(dropna=True))
        non_null = s.dropna()
        examples = [_safe_val(x) for x in non_null.unique()[:4]]
        cats = []
        if _COL_TYPES.get(col) == "categorical" and unique_n <= 50:
            cats = [str(x) for x in sorted(non_null.astype(str).unique())]

        schema.append({
            "name": col,
            "type": _COL_TYPES.get(col, "categorical"),
            "scale": _COL_SCALES.get(col, "continuous" if _COL_TYPES.get(col) == "numeric" else "nominal"),
            "valid_n": valid_n,
            "missing_n": miss_n,
            "missing_pct": round(miss_pct, 2),
            "unique_n": unique_n,
            "examples": examples,
            "categories": cats,
        })

    return _to_json({
        "loaded": True,
        "rows": rows,
        "cols": cols,
        "numeric_cols": numeric_cols,
        "categorical_cols": categorical_cols,
        "continuous_cols": continuous_cols,
        "ordinal_cols": ordinal_cols,
        "nominal_cols": nominal_cols,
        "id_cols": id_cols,
        "total_missing": total_missing,
        "missing_pct": round(missing_pct, 2),
        "complete_rows": complete_rows,
        "schema": schema,
    })


def get_preview_page(page=1, page_size=25, only_missing=False):
    """Return a paginated slice of the working DataFrame."""
    if _DF is None:
        return _to_json({"columns": [], "rows": [], "total_rows": 0, "page": 1, "total_pages": 1})

    view_df = _DF[_DF.isna().any(axis=1)] if only_missing else _DF
    total_rows = len(view_df)
    total_pages = max(1, math.ceil(total_rows / page_size))
    page = max(1, min(int(page), total_pages))

    start = (page - 1) * page_size
    end = start + page_size
    chunk = view_df.iloc[start:end]

    rows_data = []
    for idx, row in chunk.iterrows():
        rows_data.append({
            "index": int(idx) + 1,
            "values": [_safe_val(v) for v in row.tolist()]
        })

    return _to_json({
        "columns": list(_DF.columns),
        "rows": rows_data,
        "total_rows": total_rows,
        "page": page,
        "total_pages": total_pages,
    })


def clean_missing_values(strategy, scope="all", selected_cols_json="[]", constant_val=""):
    """Clean missing values via row deletion or statistical imputation."""
    global _DF
    if _DF is None:
        return _to_json({"error": "尚未載入資料集"})

    selected_cols = json.loads(selected_cols_json) if isinstance(selected_cols_json, str) else list(selected_cols_json)
    target_cols = list(_DF.columns) if scope == "all" else [c for c in selected_cols if c in _DF.columns]

    if not target_cols:
        return _to_json({"error": "請至少勾選一個欲處理的欄位。"})

    before_rows = len(_DF)
    before_miss = int(_DF[target_cols].isna().sum().sum())

    if before_miss == 0:
        return _to_json({
            "summary": json.loads(get_dataset_summary()),
            "message": "所選範圍內目前無缺失值，未進行變更。",
            "changed": False,
        })

    details = []
    if strategy == "pairwise":
        msg = "已設定為「僅排除該欄位缺失值（Pairwise）」，保留全體觀測列，分析時僅排除該變數的缺失儲存格。"
        return _to_json({
            "summary": json.loads(get_dataset_summary()),
            "message": msg,
            "changed": True,
        })
    elif strategy == "drop_rows":
        _DF = _DF.dropna(subset=target_cols).reset_index(drop=True)
        dropped = before_rows - len(_DF)
        msg = f"已刪除 {dropped} 列含缺失值的資料（剩餘 {len(_DF)} 列）。"
    elif strategy == "impute_auto":
        filled_total = 0
        for col in target_cols:
            n_miss = int(_DF[col].isna().sum())
            if n_miss == 0:
                continue
            if _COL_TYPES.get(col) == "numeric":
                val = _DF[col].median()
                if pd.notna(val):
                    _DF[col] = _DF[col].fillna(val)
                    filled_total += n_miss
                    details.append(f"{col}(中位數={val:.3g})")
            else:
                modes = _DF[col].mode(dropna=True)
                if len(modes) > 0:
                    val = modes.iloc[0]
                    _DF[col] = _DF[col].fillna(val)
                    filled_total += n_miss
                    details.append(f"{col}(眾數={val})")
        msg = f"智慧填補完成，共填補 {filled_total} 個缺失值：" + "、".join(details[:6]) + ("..." if len(details) > 6 else "")
    elif strategy in ("impute_mean", "impute_median"):
        filled_total = 0
        skipped_cat = 0
        label = "平均數" if strategy == "impute_mean" else "中位數"
        for col in target_cols:
            n_miss = int(_DF[col].isna().sum())
            if n_miss == 0:
                continue
            if _COL_TYPES.get(col) != "numeric":
                skipped_cat += n_miss
                continue
            val = _DF[col].mean() if strategy == "impute_mean" else _DF[col].median()
            if pd.notna(val):
                _DF[col] = _DF[col].fillna(val)
                filled_total += n_miss
                details.append(f"{col}={val:.3g}")
        msg = f"已以{label}填補 {filled_total} 個數值缺失值"
        if details:
            msg += "（" + "、".join(details[:5]) + ("..." if len(details) > 5 else "") + "）"
        if skipped_cat > 0:
            msg += f"；略過 {skipped_cat} 個類別缺失值。"
        return _to_json({
            "summary": json.loads(get_dataset_summary()),
            "message": msg,
            "changed": filled_total > 0,
        })
    elif strategy == "impute_mode":
        filled_total = 0
        for col in target_cols:
            n_miss = int(_DF[col].isna().sum())
            if n_miss == 0:
                continue
            modes = _DF[col].mode(dropna=True)
            if len(modes) > 0:
                val = modes.iloc[0]
                _DF[col] = _DF[col].fillna(val)
                filled_total += n_miss
                details.append(f"{col}={val}")
        msg = f"已以眾數填補 {filled_total} 個缺失值（" + "、".join(details[:5]) + "）。"
    elif strategy == "impute_constant":
        if constant_val is None or str(constant_val).strip() == "":
            return _to_json({"error": "請輸入自訂填補常數。"})
        filled_total = 0
        skipped_num = 0
        for col in target_cols:
            n_miss = int(_DF[col].isna().sum())
            if n_miss == 0:
                continue
            if _COL_TYPES.get(col) == "numeric":
                try:
                    num_val = float(constant_val)
                    _DF[col] = _DF[col].fillna(num_val)
                    filled_total += n_miss
                except ValueError:
                    if scope == "all":
                        skipped_num += n_miss
                    else:
                        return _to_json({"error": f"欄位「{col}」為數值型別，無法以非數字「{constant_val}」填補。"})
            else:
                _DF[col] = _DF[col].fillna(str(constant_val))
                filled_total += n_miss
        if filled_total == 0 and skipped_num > 0:
            return _to_json({"error": f"所選範圍內的缺失值皆屬於數值欄位，無法以非數字「{constant_val}」填補。"})
        msg = f"已以常數「{constant_val}」填補 {filled_total} 個缺失值。"
        if skipped_num > 0:
            msg += f"（略過 {skipped_num} 個數值欄位缺失值）"
    else:
        return _to_json({"error": f"不支援的清理策略：{strategy}"})

    return _to_json({
        "summary": json.loads(get_dataset_summary()),
        "message": msg,
        "changed": True,
    })


def restore_raw_data(preserve_types=True):
    """Restore original uploaded DataFrame, optionally preserving manual column type/scale overrides."""
    global _DF, _COL_TYPES, _COL_SCALES
    if _RAW_DF is None:
        return _to_json({"error": "尚無可還原的資料集"})
    _DF = _RAW_DF.copy(deep=True)
    if preserve_types:
        for col in _DF.columns:
            ctype = _COL_TYPES.get(col, _RAW_TYPES.get(col, "categorical"))
            if ctype == "numeric":
                _DF[col] = pd.to_numeric(_DF[col], errors="coerce")
            else:
                def _fmt_cat(v):
                    if pd.isna(v):
                        return np.nan
                    if isinstance(v, (float, np.floating)) and v.is_integer():
                        return str(int(v))
                    return str(v)
                _DF[col] = _DF[col].map(_fmt_cat)
    else:
        _COL_TYPES = dict(_RAW_TYPES)
        _COL_SCALES = dict(_RAW_SCALES)
    return _to_json({
        "summary": json.loads(get_dataset_summary()),
        "message": f"已還原至原始資料（{len(_DF)} 列 × {_DF.shape[1]} 欄）。",
    })


def reset_dataset():
    """Restore original uploaded DataFrame and detected column types & scales."""
    return restore_raw_data(preserve_types=False)


def export_clean_csv():
    """Return current DataFrame serialized as UTF-8 CSV."""
    if _DF is None:
        return ""
    return _DF.to_csv(index=False)


def binarize_column_by_cutoff(col, method="median", cutoff_val="", high_rule="gt", new_col=""):
    """Create a High vs. Low categorical group column from a numeric column using median, mean, or custom cutoff.
    Labels use '1_Low' and '2_High' so '1_Low' sorts first and becomes the automatic Reference level in Cox regression.
    """
    global _DF, _COL_TYPES, _COL_SCALES
    if _DF is None:
        return _to_json({"error": "尚未載入資料集"})
    if col not in _DF.columns:
        return _to_json({"error": f"找不到欄位：{col}"})

    s = pd.to_numeric(_DF[col], errors="coerce")
    valid = s.dropna()
    if len(valid) < 2:
        return _to_json({"error": f"欄位「{col}」有效數值少於 2 筆，無法進行分群。"})

    if method == "median":
        cutoff = float(valid.median())
        method_label = "中位數 (Median)"
    elif method == "mean":
        cutoff = float(valid.mean())
        method_label = "平均數 (Mean)"
    elif method == "custom":
        try:
            cutoff = float(cutoff_val)
        except (TypeError, ValueError):
            return _to_json({"error": "請輸入有效的自訂切點數值。"})
        method_label = "自訂切點"
    else:
        return _to_json({"error": f"不支援的分群方式：{method}"})

    target_name = str(new_col).strip() if str(new_col).strip() else f"{col}_Group"
    if high_rule == "gt":
        is_high = s > cutoff
        rule_desc = f"> {cutoff:.4g}"
    else:
        is_high = s >= cutoff
        rule_desc = f"≥ {cutoff:.4g}"

    grouped = pd.Series(np.nan, index=_DF.index, dtype=object)
    valid_mask = s.notna()
    grouped.loc[valid_mask & is_high] = "2_High"
    grouped.loc[valid_mask & (~is_high)] = "1_Low"

    _DF[target_name] = grouped
    _COL_TYPES[target_name] = "categorical"
    _COL_SCALES[target_name] = "nominal"

    n_low = int((grouped == "1_Low").sum())
    n_high = int((grouped == "2_High").sum())
    if n_low == 0 or n_high == 0:
        return _to_json({"error": f"以切點 {cutoff:.4g} 分群後其中一組樣本數為 0（1_Low={n_low}, 2_High={n_high}），請調整切點或分群規則。"})

    msg = (
        f"已依「{col}」{method_label} = {cutoff:.4g} 建立分群欄位「{target_name}」："
        f"1_Low (Ref, n={n_low}) vs. 2_High ({rule_desc}, n={n_high})。"
    )
    return _to_json({
        "summary": json.loads(get_dataset_summary()),
        "new_col": target_name,
        "cutoff": cutoff,
        "n_low": n_low,
        "n_high": n_high,
        "message": msg,
    })


# ============================================================
# 2. Statistical Analyses (R / SPSS / SciPy-consistent)
# ============================================================
def _numeric_summary_row(name, series, group_label=None):
    total_n = len(series)
    clean = pd.to_numeric(series, errors="coerce").dropna()
    n = len(clean)
    missing = total_n - n
    if n == 0:
        return {
            "variable": name,
            "group": group_label,
            "n": 0,
            "missing": missing,
            "mean": None, "sd": None, "se": None,
            "ci95_low": None, "ci95_high": None,
            "median": None, "q1": None, "q3": None, "iqr": None,
            "min": None, "max": None, "skew": None, "kurt": None,
        }

    arr = clean.to_numpy(dtype=float)
    mean_v = float(np.mean(arr))
    sd_v = float(np.std(arr, ddof=1)) if n > 1 else 0.0
    se_v = sd_v / math.sqrt(n) if n > 1 else None
    if n > 1 and se_v is not None:
        t_crit = float(stats.t.ppf(0.975, df=n - 1))
        ci_low = mean_v - t_crit * se_v
        ci_high = mean_v + t_crit * se_v
    else:
        ci_low = ci_high = None

    q1, med, q3 = np.percentile(arr, [25, 50, 75])
    skew_v = float(stats.skew(arr, bias=False)) if n >= 3 and sd_v > 0 else None
    kurt_v = float(stats.kurtosis(arr, bias=False)) if n >= 4 and sd_v > 0 else None
    sw_w = sw_p = None
    if 3 <= n <= 5000 and sd_v > 0:
        sw_res = stats.shapiro(arr)
        sw_w = float(sw_res.statistic)
        sw_p = float(sw_res.pvalue)

    return {
        "variable": name,
        "group": group_label,
        "n": int(n),
        "missing": int(missing),
        "mean": mean_v,
        "sd": sd_v,
        "se": se_v,
        "ci95_low": ci_low,
        "ci95_high": ci_high,
        "median": float(med),
        "q1": float(q1),
        "q3": float(q3),
        "iqr": float(q3 - q1),
        "min": float(np.min(arr)),
        "max": float(np.max(arr)),
        "skew": skew_v,
        "kurt": kurt_v,
        "shapiro_w": sw_w,
        "shapiro_p": sw_p,
    }


def run_descriptive(group_col="", var_col=""):
    """Compute descriptive statistics for numeric & categorical variables."""
    if _DF is None:
        return _to_json({"error": "尚未載入資料集"})

    group_col = group_col if (group_col and group_col in _DF.columns) else ""
    var_col = var_col if (var_col and var_col in _DF.columns) else ""

    num_cols = [c for c in _DF.columns if _COL_TYPES.get(c) == "numeric"]
    cat_cols = [c for c in _DF.columns if _COL_TYPES.get(c) == "categorical"]

    if var_col:
        target_num = [var_col] if var_col in num_cols else []
        target_cat = [var_col] if var_col in cat_cols else []
    else:
        target_num = num_cols
        target_cat = [c for c in cat_cols if c != group_col and _DF[c].nunique(dropna=True) <= 25]

    numeric_rows = []
    if group_col:
        groups = sorted(_DF[group_col].dropna().astype(str).unique())
        for col in target_num:
            for g in groups:
                sub = _DF[_DF[group_col].astype(str) == g][col]
                numeric_rows.append(_numeric_summary_row(col, sub, group_label=g))
            numeric_rows.append(_numeric_summary_row(col, _DF[col], group_label="All (總計)"))
    else:
        for col in target_num:
            numeric_rows.append(_numeric_summary_row(col, _DF[col], group_label=None))

    categorical_tables = []
    for col in target_cat:
        s = _DF[col]
        total_n = len(s)
        valid_n = int(s.notna().sum())
        miss_n = int(s.isna().sum())
        vc = s.dropna().astype(str).value_counts()
        levels = []
        for lvl, cnt in vc.items():
            levels.append({
                "level": str(lvl),
                "count": int(cnt),
                "valid_pct": round(cnt / valid_n * 100.0, 2) if valid_n > 0 else 0.0,
                "total_pct": round(cnt / total_n * 100.0, 2) if total_n > 0 else 0.0,
            })
        categorical_tables.append({
            "variable": col,
            "valid_n": valid_n,
            "missing": miss_n,
            "levels": levels,
        })

    return _to_json({
        "test": "descriptive",
        "group_col": group_col or None,
        "var_col": var_col or None,
        "numeric_rows": numeric_rows,
        "categorical_tables": categorical_tables,
    })


def run_welch_ttest(outcome_col, group_col, g1, g2, alternative="two-sided", equal_var=False):
    """Independent two-sample t-test (Welch by default, or Student when equal_var=True)."""
    if _DF is None:
        return _to_json({"error": "尚未載入資料集"})
    if outcome_col not in _DF.columns or group_col not in _DF.columns:
        return _to_json({"error": "請選擇有效的依變數與分組變數。"})
    if str(g1) == str(g2):
        return _to_json({"error": "組別 1 與組別 2 不可相同，請選擇兩個不同的組別。"})

    sub = _DF[[outcome_col, group_col]].dropna()
    sub_g = sub[group_col].astype(str)
    x1 = pd.to_numeric(sub.loc[sub_g == str(g1), outcome_col], errors="coerce").dropna().to_numpy(dtype=float)
    x2 = pd.to_numeric(sub.loc[sub_g == str(g2), outcome_col], errors="coerce").dropna().to_numpy(dtype=float)

    n1, n2 = len(x1), len(x2)
    if n1 < 2 or n2 < 2:
        return _to_json({"error": f"每組至少需有 2 筆有效數值觀測（{g1}: n={n1}, {g2}: n={n2}）。"})

    m1, m2 = float(np.mean(x1)), float(np.mean(x2))
    v1, v2 = float(np.var(x1, ddof=1)), float(np.var(x2, ddof=1))
    sd1, sd2 = math.sqrt(v1), math.sqrt(v2)
    se1, se2 = sd1 / math.sqrt(n1), sd2 / math.sqrt(n2)

    if v1 == 0 and v2 == 0:
        return _to_json({"error": "兩組變異數皆為 0，無法執行 t 檢定。"})

    equal_var = bool(equal_var)
    if equal_var:
        df_t = float(n1 + n2 - 2)
        pooled_var_t = ((n1 - 1) * v1 + (n2 - 1) * v2) / df_t
        se_diff = math.sqrt(pooled_var_t * (1.0 / n1 + 1.0 / n2))
        method_label = "Student's independent t-test"
    else:
        se_diff_sq = v1 / n1 + v2 / n2
        se_diff = math.sqrt(se_diff_sq)
        denom = ((v1 / n1) ** 2) / (n1 - 1) + ((v2 / n2) ** 2) / (n2 - 1)
        df_t = (se_diff_sq ** 2) / denom
        method_label = "Welch's independent t-test"

    res = stats.ttest_ind(x1, x2, equal_var=equal_var, alternative=alternative)
    t_stat = float(res.statistic)
    p_val = float(res.pvalue)
    mean_diff = m1 - m2

    # Two-sided 95% confidence interval for mean difference
    t_crit = float(stats.t.ppf(0.975, df=df_t))
    ci_low = mean_diff - t_crit * se_diff
    ci_high = mean_diff + t_crit * se_diff

    # Effect sizes: Pooled Cohen's d & Hedges' g
    pooled_var = ((n1 - 1) * v1 + (n2 - 1) * v2) / (n1 + n2 - 2)
    pooled_sd = math.sqrt(pooled_var) if pooled_var > 0 else None
    cohens_d = (mean_diff / pooled_sd) if pooled_sd else None
    hedges_g = (cohens_d * (1.0 - 3.0 / (4.0 * (n1 + n2) - 9.0))) if (cohens_d is not None and (n1 + n2) > 2) else None

    # Reference: Levene's test (Brown-Forsythe median-centered)
    lev_stat, lev_p = stats.levene(x1, x2, center="median")

    # Individual group 95% CIs
    g1_ci = stats.t.ppf(0.975, df=n1 - 1) * se1
    g2_ci = stats.t.ppf(0.975, df=n2 - 1) * se2

    alt_text = {
        "two-sided": "two-tailed",
        "greater": "one-tailed (Group 1 > Group 2)",
        "less": "one-tailed (Group 1 < Group 2)",
    }.get(alternative, "two-tailed")

    sig_word = "顯著差異" if p_val < 0.05 else "無顯著差異"
    apa = (
        f"{method_label} ({alt_text}) 顯示，{outcome_col} 在 {g1} "
        f"(M = {m1:.3f}, SD = {sd1:.3f}, n = {n1}) 與 {g2} "
        f"(M = {m2:.3f}, SD = {sd2:.3f}, n = {n2}) 之間達{sig_word}："
        f"t({df_t:.2f}) = {t_stat:.4f}, p = {_fmt_p(p_val)}, "
        f"Mean Diff = {mean_diff:.3f} (95% CI [{ci_low:.3f}, {ci_high:.3f}])"
        + (f", Hedges' g = {hedges_g:.3f}." if hedges_g is not None else ".")
    )

    return _to_json({
        "test": "welch_ttest",
        "method_label": method_label,
        "equal_var": equal_var,
        "outcome_col": outcome_col,
        "group_col": group_col,
        "alternative": alternative,
        "t_stat": t_stat,
        "df": df_t,
        "p_value": p_val,
        "p_formatted": _fmt_p(p_val),
        "stars": _sig_stars(p_val),
        "mean_diff": mean_diff,
        "se_diff": se_diff,
        "ci95_low": ci_low,
        "ci95_high": ci_high,
        "cohens_d": cohens_d,
        "hedges_g": hedges_g,
        "levene_stat": float(lev_stat),
        "levene_p": float(lev_p),
        "groups": [
            {"name": str(g1), "n": n1, "mean": m1, "sd": sd1, "se": se1, "ci95_low": m1 - g1_ci, "ci95_high": m1 + g1_ci},
            {"name": str(g2), "n": n2, "mean": m2, "sd": sd2, "se": se2, "ci95_low": m2 - g2_ci, "ci95_high": m2 + g2_ci},
        ],
        "apa": apa,
    })


def run_oneway_anova(outcome_col, group_col, run_tukey=True):
    """Standard Fisher One-way ANOVA + Levene's test + Welch's ANOVA + Tukey HSD."""
    if _DF is None:
        return _to_json({"error": "尚未載入資料集"})
    if outcome_col not in _DF.columns or group_col not in _DF.columns:
        return _to_json({"error": "請選擇有效的依變數與分組因子。"})

    sub = _DF[[outcome_col, group_col]].dropna()
    sub[outcome_col] = pd.to_numeric(sub[outcome_col], errors="coerce")
    sub = sub.dropna()
    sub[group_col] = sub[group_col].astype(str)

    group_names = sorted(sub[group_col].unique())
    arrays = []
    valid_names = []
    dropped_names = []
    for name in group_names:
        vals = sub.loc[sub[group_col] == name, outcome_col].to_numpy(dtype=float)
        if len(vals) >= 2:
            arrays.append(vals)
            valid_names.append(name)
        else:
            dropped_names.append(f"{name} (n={len(vals)})")

    k = len(arrays)
    if k < 2:
        return _to_json({"error": "One-way ANOVA 至少需要 2 個樣本數 ≥ 2 的組別。"})

    all_vals = np.concatenate(arrays)
    N = len(all_vals)
    grand_mean = float(np.mean(all_vals))

    # Standard ANOVA Sum of Squares
    ss_between = float(sum(len(a) * (np.mean(a) - grand_mean) ** 2 for a in arrays))
    ss_within = float(sum(np.sum((a - np.mean(a)) ** 2) for a in arrays))
    ss_total = ss_between + ss_within

    df_between = k - 1
    df_within = N - k
    df_total = N - 1

    ms_between = ss_between / df_between
    ms_within = ss_within / df_within if df_within > 0 else 0.0

    f_stat, p_val = stats.f_oneway(*arrays)
    f_stat, p_val = float(f_stat), float(p_val)

    # Effect sizes
    eta_sq = (ss_between / ss_total) if ss_total > 0 else 0.0
    omega_sq = max(0.0, (ss_between - df_between * ms_within) / (ss_total + ms_within)) if (ss_total + ms_within) > 0 else 0.0

    # Levene's test for homogeneity of variance (Brown-Forsythe)
    lev_stat, lev_p = stats.levene(*arrays, center="median")

    # Welch's One-Way ANOVA (exact R oneway.test(var.equal=FALSE))
    welch_f = welch_df1 = welch_df2 = welch_p = None
    group_vars = [float(np.var(a, ddof=1)) for a in arrays]
    if all(v > 0 for v in group_vars):
        ns = np.array([len(a) for a in arrays], dtype=float)
        means = np.array([np.mean(a) for a in arrays], dtype=float)
        vs = np.array(group_vars, dtype=float)
        w = ns / vs
        w_sum = np.sum(w)
        x_bar_w = np.sum(w * means) / w_sum
        num = np.sum(w * (means - x_bar_w) ** 2) / (k - 1)
        lam = np.sum(((1.0 - w / w_sum) ** 2) / (ns - 1.0))
        denom = 1.0 + (2.0 * (k - 2.0) / (k ** 2 - 1.0)) * lam
        welch_f = float(num / denom)
        welch_df1 = float(k - 1)
        welch_df2 = float((k ** 2 - 1.0) / (3.0 * lam)) if lam > 0 else float(df_within)
        welch_p = float(stats.f.sf(welch_f, welch_df1, welch_df2))

    # Group summaries
    group_summaries = []
    for name, arr in zip(valid_names, arrays):
        n_i = len(arr)
        m_i = float(np.mean(arr))
        sd_i = float(np.std(arr, ddof=1))
        se_i = sd_i / math.sqrt(n_i)
        ci_half = float(stats.t.ppf(0.975, df=n_i - 1) * se_i)
        group_summaries.append({
            "name": name, "n": n_i, "mean": m_i, "sd": sd_i, "se": se_i,
            "ci95_low": m_i - ci_half, "ci95_high": m_i + ci_half,
        })

    # Post-hoc Tukey HSD (SciPy >= 1.8)
    tukey_rows = []
    if run_tukey and k >= 2:
        tk = stats.tukey_hsd(*arrays)
        ci = tk.confidence_interval(confidence_level=0.95)
        for i in range(k):
            for j in range(i + 1, k):
                diff_ij = float(np.mean(arrays[i]) - np.mean(arrays[j]))
                p_adj = float(tk.pvalue[i, j])
                tukey_rows.append({
                    "group1": valid_names[i],
                    "group2": valid_names[j],
                    "mean_diff": diff_ij,
                    "ci95_low": float(ci.low[i, j]),
                    "ci95_high": float(ci.high[i, j]),
                    "p_adj": p_adj,
                    "p_formatted": _fmt_p(p_adj),
                    "stars": _sig_stars(p_adj),
                    "significant": bool(p_adj < 0.05),
                })

    sig_word = "顯著差異" if p_val < 0.05 else "無顯著差異"
    apa = (
        f"One-way ANOVA 顯示，{outcome_col} 在 {group_col} 各組別間達{sig_word}："
        f"F({df_between}, {df_within}) = {f_stat:.4f}, p = {_fmt_p(p_val)}, "
        f"η² = {eta_sq:.4f}, ω² = {omega_sq:.4f}。"
    )

    return _to_json({
        "test": "oneway_anova",
        "outcome_col": outcome_col,
        "group_col": group_col,
        "k": k,
        "N": N,
        "f_stat": f_stat,
        "p_value": p_val,
        "p_formatted": _fmt_p(p_val),
        "stars": _sig_stars(p_val),
        "eta_sq": eta_sq,
        "omega_sq": omega_sq,
        "anova_table": [
            {"source": f"組間 ({group_col})", "ss": ss_between, "df": df_between, "ms": ms_between, "f": f_stat, "p": p_val, "p_formatted": _fmt_p(p_val)},
            {"source": "組內 (Residual / Error)", "ss": ss_within, "df": df_within, "ms": ms_within, "f": None, "p": None, "p_formatted": "—"},
            {"source": "總計 (Total)", "ss": ss_total, "df": df_total, "ms": None, "f": None, "p": None, "p_formatted": "—"},
        ],
        "levene_stat": float(lev_stat),
        "levene_p": float(lev_p),
        "welch_anova": {
            "f": welch_f, "df1": welch_df1, "df2": welch_df2,
            "p": welch_p, "p_formatted": _fmt_p(welch_p),
        } if welch_f is not None else None,
        "groups": group_summaries,
        "tukey_hsd": tukey_rows,
        "dropped_groups": dropped_names,
        "apa": apa,
    })


def run_chi_square(row_col, col_col, use_yates=False):
    """Pearson Chi-square test of independence (+ Yates & Fisher's Exact for 2x2)."""
    if _DF is None:
        return _to_json({"error": "尚未載入資料集"})
    if row_col not in _DF.columns or col_col not in _DF.columns:
        return _to_json({"error": "請選擇有效的列變數與欄變數。"})
    if row_col == col_col:
        return _to_json({"error": "列變數與欄變數不可相同。"})

    sub = _DF[[row_col, col_col]].dropna()
    if len(sub) == 0:
        return _to_json({"error": "所選兩個欄位沒有共同的非缺失觀測值。"})

    ct = pd.crosstab(sub[row_col].astype(str), sub[col_col].astype(str))
    r, c = ct.shape
    if r < 2 or c < 2:
        return _to_json({"error": f"列聯表維度為 {r}×{c}，至少需要 2×2 才能執行卡方檢定。"})

    obs = ct.to_numpy(dtype=float)
    N = int(obs.sum())

    # Standard Pearson chi-square (matches SPSS / Prism)
    chi2_pearson, p_pearson, dof, expected = stats.chi2_contingency(obs, correction=False)

    # Yates continuity correction (applicable to 2x2 tables; default in R chisq.test)
    is_2x2 = (r == 2 and c == 2)
    chi2_yates = p_yates = fisher_or = fisher_p = None
    if is_2x2:
        chi2_yates, p_yates, _, _ = stats.chi2_contingency(obs, correction=True)
        fisher_res = stats.fisher_exact(obs, alternative="two-sided")
        fisher_or = float(fisher_res.statistic)
        fisher_p = float(fisher_res.pvalue)

    primary_chi2 = float(chi2_yates) if (is_2x2 and use_yates) else float(chi2_pearson)
    primary_p = float(p_yates) if (is_2x2 and use_yates) else float(p_pearson)
    primary_label = "Yates 連續性校正 χ²" if (is_2x2 and use_yates) else "Pearson χ²"

    # Effect size: Cramér's V (equals |Phi| for 2x2)
    min_dim = min(r - 1, c - 1)
    cramers_v = math.sqrt(chi2_pearson / (N * min_dim)) if (N * min_dim) > 0 else 0.0

    # Assumption check: Cochran's rule (expected < 5)
    cells_lt5 = int(np.sum(expected < 5.0))
    cells_lt1 = int(np.sum(expected < 1.0))
    pct_lt5 = cells_lt5 / (r * c) * 100.0
    assumption_warn = (pct_lt5 > 20.0) or (cells_lt1 > 0)

    row_labels = [str(x) for x in ct.index.tolist()]
    col_labels = [str(x) for x in ct.columns.tolist()]
    row_totals = obs.sum(axis=1).tolist()
    col_totals = obs.sum(axis=0).tolist()

    table_rows = []
    for i, r_lbl in enumerate(row_labels):
        cells = []
        for j in range(c):
            cnt = int(obs[i, j])
            exp_v = float(expected[i, j])
            r_pct = (cnt / row_totals[i] * 100.0) if row_totals[i] > 0 else 0.0
            c_pct = (cnt / col_totals[j] * 100.0) if col_totals[j] > 0 else 0.0
            cells.append({
                "observed": cnt,
                "expected": round(exp_v, 2),
                "row_pct": round(r_pct, 1),
                "col_pct": round(c_pct, 1),
            })
        table_rows.append({
            "label": r_lbl,
            "cells": cells,
            "total": int(row_totals[i]),
            "total_pct": round(row_totals[i] / N * 100.0, 1),
        })

    sig_word = "顯著關聯" if primary_p < 0.05 else "無顯著關聯"
    apa = (
        f"卡方獨立性檢定（{primary_label}）顯示，{row_col} 與 {col_col} 之間{sig_word}："
        f"χ²({int(dof)}, N = {N}) = {primary_chi2:.4f}, p = {_fmt_p(primary_p)}, "
        f"Cramér's V = {cramers_v:.4f}"
        + (f"（Fisher 精確檢定 p = {_fmt_p(fisher_p)}, OR = {fisher_or:.3f}）。" if is_2x2 else "。")
    )

    return _to_json({
        "test": "chi_square",
        "row_col": row_col,
        "col_col": col_col,
        "N": N,
        "dof": int(dof),
        "is_2x2": is_2x2,
        "primary_label": primary_label,
        "primary_chi2": primary_chi2,
        "primary_p": primary_p,
        "primary_p_formatted": _fmt_p(primary_p),
        "stars": _sig_stars(primary_p),
        "pearson_chi2": float(chi2_pearson),
        "pearson_p": float(p_pearson),
        "yates_chi2": float(chi2_yates) if chi2_yates is not None else None,
        "yates_p": float(p_yates) if p_yates is not None else None,
        "fisher_or": fisher_or,
        "fisher_p": fisher_p,
        "cramers_v": cramers_v,
        "cells_lt5": cells_lt5,
        "total_cells": r * c,
        "pct_lt5": round(pct_lt5, 1),
        "min_expected": float(np.min(expected)),
        "assumption_warn": assumption_warn,
        "col_labels": col_labels,
        "col_totals": [int(x) for x in col_totals],
        "table_rows": table_rows,
        "apa": apa,
    })


def run_pearson(mode="pairwise", x_col="", y_col="", matrix_cols_json="[]"):
    """Pearson correlation analysis: detailed pairwise test OR multi-variable matrix."""
    if _DF is None:
        return _to_json({"error": "尚未載入資料集"})

    if mode == "pairwise":
        if x_col not in _DF.columns or y_col not in _DF.columns:
            return _to_json({"error": "請選擇有效的數值變數 X 與 Y。"})
        if x_col == y_col:
            return _to_json({"error": "變數 X 與變數 Y 不可相同。"})

        sub = pd.DataFrame({
            "x": pd.to_numeric(_DF[x_col], errors="coerce"),
            "y": pd.to_numeric(_DF[y_col], errors="coerce"),
        }).dropna()

        n = len(sub)
        if n < 3:
            return _to_json({"error": f"有效配對樣本數不足（n = {n}），至少需要 3 對觀測值。"})

        x = sub["x"].to_numpy(dtype=float)
        y = sub["y"].to_numpy(dtype=float)

        if np.std(x, ddof=1) == 0 or np.std(y, ddof=1) == 0:
            return _to_json({"error": "其中一個變數為常數（變異數為 0），無法計算 Pearson 相關係數。"})

        res = stats.pearsonr(x, y)
        r = float(res.statistic)
        p_val = float(res.pvalue)
        r_sq = r ** 2
        df_corr = n - 2
        t_stat = (r * math.sqrt(df_corr / max(1e-15, 1.0 - r_sq))) if abs(r) < 1.0 else float("inf")

        # 95% CI via Fisher's z-transformation (matches R cor.test)
        if n >= 4 and abs(r) < 1.0:
            z = math.atanh(r)
            se_z = 1.0 / math.sqrt(n - 3)
            z_crit = float(stats.norm.ppf(0.975))
            ci_low = math.tanh(z - z_crit * se_z)
            ci_high = math.tanh(z + z_crit * se_z)
        else:
            ci_low = ci_high = None

        lr = stats.linregress(x, y)
        slope = float(lr.slope)
        intercept = float(lr.intercept)

        direction = "正相關" if r > 0 else "負相關"
        abs_r = abs(r)
        strength = "極強" if abs_r >= 0.8 else ("強" if abs_r >= 0.6 else ("中等" if abs_r >= 0.4 else ("弱" if abs_r >= 0.2 else "極弱")))
        sig_word = "達統計顯著" if p_val < 0.05 else "未達統計顯著"
        ci_str = f"95% CI [{ci_low:.3f}, {ci_high:.3f}]" if ci_low is not None else "95% CI N/A"

        apa = (
            f"Pearson 相關分析顯示，{x_col} 與 {y_col} 呈{strength}{direction}且{sig_word}："
            f"r({df_corr}) = {r:.4f}, R² = {r_sq:.4f}, t = {t_stat:.4f}, "
            f"p = {_fmt_p(p_val)}, {ci_str}（n = {n}）。"
        )

        return _to_json({
            "test": "pearson_pairwise",
            "x_col": x_col,
            "y_col": y_col,
            "n": n,
            "r": r,
            "r_sq": r_sq,
            "t_stat": t_stat,
            "df": df_corr,
            "p_value": p_val,
            "p_formatted": _fmt_p(p_val),
            "stars": _sig_stars(p_val),
            "ci95_low": ci_low,
            "ci95_high": ci_high,
            "slope": slope,
            "intercept": intercept,
            "apa": apa,
        })

    # Matrix mode
    cols = json.loads(matrix_cols_json) if isinstance(matrix_cols_json, str) else list(matrix_cols_json)
    cols = [c for c in cols if c in _DF.columns and _COL_TYPES.get(c) == "numeric"]
    if len(cols) < 2:
        return _to_json({"error": "相關矩陣至少需勾選 2 個數值欄位。"})

    matrix = []
    for c1 in cols:
        row_cells = []
        for c2 in cols:
            if c1 == c2:
                n_val = int(pd.to_numeric(_DF[c1], errors="coerce").notna().sum())
                row_cells.append({"r": 1.0, "p": None, "p_formatted": "—", "stars": "", "n": n_val, "diag": True})
            else:
                pair = pd.DataFrame({
                    "a": pd.to_numeric(_DF[c1], errors="coerce"),
                    "b": pd.to_numeric(_DF[c2], errors="coerce"),
                }).dropna()
                n_pair = len(pair)
                if n_pair >= 3 and pair["a"].std(ddof=1) > 0 and pair["b"].std(ddof=1) > 0:
                    res = stats.pearsonr(pair["a"], pair["b"])
                    rv, pv = float(res.statistic), float(res.pvalue)
                    row_cells.append({
                        "r": rv, "p": pv, "p_formatted": _fmt_p(pv),
                        "stars": _sig_stars(pv), "n": n_pair, "diag": False
                    })
                else:
                    row_cells.append({"r": None, "p": None, "p_formatted": "NA", "stars": "", "n": n_pair, "diag": False})
        matrix.append({"variable": c1, "cells": row_cells})

    return _to_json({
        "test": "pearson_matrix",
        "columns": cols,
        "matrix": matrix,
    })


# ============================================================
# 3. Publication-Ready Plotting (Seaborn + Matplotlib)
# ============================================================
def _resolve_palette(name, n_colors=6):
    if name in CUSTOM_PALETTES:
        base = CUSTOM_PALETTES[name]
        if n_colors <= len(base):
            return base[:max(1, n_colors)]
        return sns.color_palette(base, n_colors=n_colors)
    return sns.color_palette(name, n_colors=max(1, n_colors))


# ============================================================
# 24 Seaborn Plotters Registry (Axes-level & Figure-level)
# ============================================================
PLOTTERS = {
    # 1. 類別比較 (Categorical)
    "barplot":     {"fn": sns.barplot,     "family": "類別比較", "label": "Bar Plot (長條圖 + 誤差線)",      "level": "axes",   "x": "cat",  "y": "num",  "hue": True},
    "boxplot":     {"fn": sns.boxplot,     "family": "類別比較", "label": "Box Plot (盒鬚圖)",               "level": "axes",   "x": "cat",  "y": "num",  "hue": True},
    "violinplot":  {"fn": sns.violinplot,  "family": "類別比較", "label": "Violin Plot (小提琴圖)",          "level": "axes",   "x": "cat",  "y": "num",  "hue": True},
    "boxenplot":   {"fn": sns.boxenplot,   "family": "類別比較", "label": "Boxen Plot (增強分位盒圖)",       "level": "axes",   "x": "cat",  "y": "num",  "hue": True},
    "stripplot":   {"fn": sns.stripplot,   "family": "類別比較", "label": "Strip Plot (分組散點圖)",         "level": "axes",   "x": "cat",  "y": "num",  "hue": True},
    "swarmplot":   {"fn": sns.swarmplot,   "family": "類別比較", "label": "Swarm Plot (蜂群圖)",             "level": "axes",   "x": "cat",  "y": "num",  "hue": True},
    "pointplot":   {"fn": sns.pointplot,   "family": "類別比較", "label": "Point Plot (均值折點誤差圖)",     "level": "axes",   "x": "cat",  "y": "num",  "hue": True},
    "countplot":   {"fn": sns.countplot,   "family": "類別比較", "label": "Count Plot (類別計數圖)",         "level": "axes",   "x": "cat",  "y": "none", "hue": True},
    # 2. 分布 (Distribution)
    "histplot":    {"fn": sns.histplot,    "family": "分布",     "label": "Hist Plot (直方圖)",              "level": "axes",   "x": "num",  "y": "opt",  "hue": True},
    "kdeplot":     {"fn": sns.kdeplot,     "family": "分布",     "label": "KDE Plot (核密度曲線圖)",         "level": "axes",   "x": "num",  "y": "opt",  "hue": True},
    "ecdfplot":    {"fn": sns.ecdfplot,    "family": "分布",     "label": "ECDF Plot (經驗累積分布圖)",      "level": "axes",   "x": "num",  "y": "none", "hue": True},
    "rugplot":     {"fn": sns.rugplot,     "family": "分布",     "label": "Rug Plot (邊際地毯圖)",           "level": "axes",   "x": "num",  "y": "opt",  "hue": True},
    # 3. 關係 (Relational)
    "scatterplot": {"fn": sns.scatterplot, "family": "關係",     "label": "Scatter Plot (散佈圖)",           "level": "axes",   "x": "num",  "y": "num",  "hue": True},
    "lineplot":    {"fn": sns.lineplot,    "family": "關係",     "label": "Line Plot (趨勢折線圖)",          "level": "axes",   "x": "num",  "y": "num",  "hue": True},
    # 4. 迴歸 (Regression)
    "regplot":     {"fn": sns.regplot,     "family": "迴歸",     "label": "Reg Plot (線性迴歸與 95% CI)",    "level": "axes",   "x": "num",  "y": "num",  "hue": False},
    "residplot":   {"fn": sns.residplot,   "family": "迴歸",     "label": "Resid Plot (迴歸殘差圖)",         "level": "axes",   "x": "num",  "y": "num",  "hue": False},
    "lmplot":      {"fn": sns.lmplot,      "family": "迴歸",     "label": "LM Plot (分組多面板迴歸圖)",      "level": "figure", "x": "num",  "y": "num",  "hue": True},
    # 5. 矩陣 (Matrix)
    "heatmap":     {"fn": sns.heatmap,     "family": "矩陣",     "label": "Heatmap (相關係數熱圖)",          "level": "axes",   "x": "none", "y": "none", "hue": False},
    "clustermap":  {"fn": sns.clustermap,  "family": "矩陣",     "label": "Clustermap (階層分群熱圖)",       "level": "figure", "x": "none", "y": "none", "hue": False},
    # 6. 多面板 (Multi-panel)
    "catplot":     {"fn": sns.catplot,     "family": "多面板",   "label": "Cat Plot (類別多面板圖)",         "level": "figure", "x": "cat",  "y": "num",  "hue": True},
    "displot":     {"fn": sns.displot,     "family": "多面板",   "label": "Dis Plot (分布多面板圖)",         "level": "figure", "x": "num",  "y": "none", "hue": True},
    "relplot":     {"fn": sns.relplot,     "family": "多面板",   "label": "Rel Plot (關係多面板圖)",         "level": "figure", "x": "num",  "y": "num",  "hue": True},
    "pairplot":    {"fn": sns.pairplot,    "family": "多面板",   "label": "Pair Plot (全數值成對矩陣圖)",    "level": "figure", "x": "none", "y": "none", "hue": True},
    "jointplot":   {"fn": sns.jointplot,   "family": "多面板",   "label": "Joint Plot (雙變量聯合邊際圖)",   "level": "figure", "x": "num",  "y": "num",  "hue": True},
}


def get_plotters_catalog():
    """Return all registered plotters grouped by family so frontend stays in sync with PLOTTERS."""
    families = []
    seen = {}
    for key, meta in PLOTTERS.items():
        fam = meta["family"]
        if fam not in seen:
            seen[fam] = {"family": fam, "items": []}
            families.append(seen[fam])
        seen[fam]["items"].append({
            "key": key,
            "label": meta["label"],
            "level": meta["level"],
            "x": meta["x"],
            "y": meta["y"],
            "hue": meta["hue"],
        })
    return _to_json({"families": families})


def _draw_sig_brackets(ax, plot_df, x_col, order, brackets):
    """Draw horizontal significance brackets with *, **, ***, ns above bars."""
    if not brackets:
        return
    pos_map = {str(lbl): idx for idx, lbl in enumerate(order)}
    cur_lo, cur_hi = ax.get_ylim()
    y_span = max(1e-6, cur_hi - cur_lo)

    # Estimate max top of bars/errorbars/lines per x position
    base_top = cur_hi * 0.85
    if ax.patches:
        patch_tops = [p.get_y() + p.get_height() for p in ax.patches if not math.isnan(p.get_height())]
        if patch_tops:
            base_top = max(base_top, max(patch_tops))
    for ln in ax.lines:
        yd = np.asarray(ln.get_ydata(), dtype=float)
        if len(yd) > 0 and np.any(np.isfinite(yd)):
            base_top = max(base_top, float(np.nanmax(yd)))

    step_h = y_span * 0.085
    tick_h = y_span * 0.025
    cur_y = base_top + y_span * 0.045

    valid_count = 0
    for br in brackets:
        ga = str(br.get("a", ""))
        gb = str(br.get("b", ""))
        sym = str(br.get("symbol", "*"))
        if ga not in pos_map or gb not in pos_map or ga == gb:
            continue
        x1, x2 = pos_map[ga], pos_map[gb]
        if x1 > x2:
            x1, x2 = x2, x1

        y_bar = cur_y + valid_count * step_h
        ax.plot([x1, x1, x2, x2], [y_bar - tick_h, y_bar, y_bar, y_bar - tick_h], color="#0F172A", linewidth=1.35, clip_on=False)
        ax.text(
            (x1 + x2) / 2.0,
            y_bar + y_span * 0.008,
            sym,
            ha="center",
            va="bottom",
            fontsize=11 if sym != "ns" else 9.5,
            fontweight="bold",
            color="#0F172A",
            clip_on=False,
        )
        valid_count += 1

    if valid_count > 0:
        needed_top = cur_y + valid_count * step_h + y_span * 0.06
        if needed_top > cur_hi:
            ax.set_ylim(cur_lo, needed_top)


def _build_figure(cfg):
    """Build a publication-grade matplotlib Figure using the PLOTTERS registry (Axes & Figure level)."""
    if _DF is None:
        raise ValueError("尚未載入資料集。")

    chart_type = cfg.get("chart_type", "barplot")
    # Backward-compatible aliases
    alias_map = {"box": "boxplot", "scatter": "scatterplot", "bar": "barplot"}
    chart_type = alias_map.get(chart_type, chart_type)

    if chart_type == "km":
        time_col = cfg.get("x_col", "")
        event_col = cfg.get("y_col", "")
        group_col = cfg.get("hue_col") or ""
        event_val = cfg.get("km_event_val", "1")
        extra = [group_col] if (group_col and group_col in _DF.columns) else []
        sub = _prepare_survival_df(time_col, event_col, event_val, extra_cols=extra)
        km_cfg = dict(cfg)
        km_cfg["time_col"] = time_col
        return _build_km_figure(sub, group_col, km_cfg)

    if chart_type == "cox_forest":
        time_col = cfg.get("x_col", "")
        event_col = cfg.get("y_col", "")
        event_val = cfg.get("km_event_val", "1")
        ties = cfg.get("cox_ties", "efron")
        covs = cfg.get("cox_covariates") or []
        if not covs and cfg.get("hue_col"):
            covs = [cfg.get("hue_col")]
        if not covs:
            raise ValueError("請於分組／共變項欄位選擇至少 1 個 Cox 迴歸變數。")
        cox_res = json.loads(run_cox_regression(time_col, event_col, event_val, json.dumps(covs), ties))
        if "error" in cox_res:
            raise ValueError(cox_res["error"])
        return _build_forest_figure(cox_res["terms"], cfg)

    if chart_type not in PLOTTERS:
        raise ValueError(f"未登記的繪圖類型：{chart_type}")

    meta = PLOTTERS[chart_type]
    plot_fn = meta["fn"]
    is_figure_level = meta["level"] == "figure"

    # Typography & theme settings
    style_name = cfg.get("style", "ticks")
    font_family = cfg.get("font_family", "DejaVu Sans")
    if font_family == "Noto Sans TC" and _CJK_FONT_NAME:
        resolved_fonts = [_CJK_FONT_NAME, "DejaVu Sans"]
    else:
        resolved_fonts = [font_family, "DejaVu Sans"]
        if _CJK_FONT_NAME:
            resolved_fonts.append(_CJK_FONT_NAME)

    title_size = float(cfg.get("font_title", 14))
    label_size = float(cfg.get("font_label", 12))
    tick_size = float(cfg.get("font_tick", 10))
    legend_size = float(cfg.get("font_legend", 10))

    sns.set_theme(style=style_name, rc={
        "font.family": "sans-serif" if "Sans" in resolved_fonts[0] else ("serif" if "Serif" in resolved_fonts[0] or "STIX" in resolved_fonts[0] else "monospace"),
        "font.sans-serif": resolved_fonts,
        "font.serif": resolved_fonts,
        "font.monospace": resolved_fonts,
        "axes.unicode_minus": False,
        "svg.fonttype": "none",
        "axes.edgecolor": "#1E293B",
        "axes.linewidth": 1.0,
        "xtick.color": "#1E293B",
        "ytick.color": "#1E293B",
        "text.color": "#0F172A",
        "axes.labelcolor": "#0F172A",
    })
    plt.rcParams["font.family"] = resolved_fonts[0]

    fig_w = max(3.5, min(14.0, float(cfg.get("width", 7.0))))
    fig_h = max(3.0, min(11.0, float(cfg.get("height", 5.0))))
    palette_name = cfg.get("palette", "impressionist")

    x_col = cfg.get("x_col", "")
    y_col = cfg.get("y_col", "")
    hue_col = cfg.get("hue_col") or None
    if hue_col == "" or hue_col not in _DF.columns or not meta["hue"]:
        hue_col = None

    # ---------------- Matrix / Pairplot Special Preparation ----------------
    num_cols = [c for c in _DF.columns if _COL_TYPES.get(c) == "numeric"]

    if chart_type in ("heatmap", "clustermap"):
        if len(num_cols) < 2:
            raise ValueError("熱圖需要至少 2 個數值欄位以計算相關係數矩陣。")
        corr_df = _DF[num_cols].apply(pd.to_numeric, errors="coerce").corr()
        cmap_name = cfg.get("heatmap_cmap", "coolwarm")
        show_annot = bool(cfg.get("heatmap_annot", True))
        if chart_type == "clustermap":
            g = sns.clustermap(
                corr_df, cmap=cmap_name, annot=show_annot, fmt=".2f",
                vmin=-1, vmax=1, center=0, linewidths=0.5,
                figsize=(max(6.0, fig_w), max(5.5, fig_h)),
            )
            fig = g.figure
            if (cfg.get("title") or "").strip():
                fig.suptitle(cfg.get("title").strip(), fontsize=title_size, fontweight="bold", y=1.02)
            return fig
        else:
            fig, ax = plt.subplots(figsize=(fig_w, fig_h), dpi=150)
            fig.patch.set_facecolor("white")
            sns.heatmap(
                corr_df, cmap=cmap_name, annot=show_annot, fmt=".2f",
                vmin=-1, vmax=1, center=0, linewidths=0.5, square=True,
                annot_kws={"size": max(7.5, tick_size - 1)}, ax=ax,
            )
            title_str = (cfg.get("title") or "").strip() or "Correlation Matrix Heatmap"
            ax.set_title(title_str, fontsize=title_size, fontweight="bold", pad=12)
            ax.tick_params(axis="both", labelsize=tick_size)
            fig.tight_layout()
            return fig

    if chart_type == "pairplot":
        pair_cols = num_cols[:6]
        if len(pair_cols) < 2:
            raise ValueError("Pair Plot 至少需要 2 個數值欄位。")
        use_cols = list(dict.fromkeys(pair_cols + ([hue_col] if hue_col else [])))
        sub_df = _DF[use_cols].copy()
        for c in pair_cols:
            sub_df[c] = pd.to_numeric(sub_df[c], errors="coerce")
        if hue_col:
            sub_df[hue_col] = sub_df[hue_col].map(lambda v: np.nan if pd.isna(v) else str(v))
        sub_df = sub_df.dropna()
        n_hue = max(1, int(sub_df[hue_col].nunique())) if hue_col else 1
        pal = _resolve_palette(palette_name, n_colors=n_hue)
        g = sns.pairplot(sub_df, vars=pair_cols, hue=hue_col, palette=pal if hue_col else None, corner=bool(cfg.get("pair_corner", False)))
        fig = g.figure
        if (cfg.get("title") or "").strip():
            fig.suptitle(cfg.get("title").strip(), fontsize=title_size, fontweight="bold", y=1.02)
        return fig

    # ---------------- Standard X / Y / Hue DataFrame Preparation ----------------
    if meta["x"] != "none" and x_col not in _DF.columns:
        raise ValueError("請選擇有效的 X 軸欄位。")
    if meta["y"] == "num" and y_col not in _DF.columns:
        raise ValueError("請選擇有效的 Y 軸數值欄位。")

    use_y = (meta["y"] == "num") or (meta["y"] == "opt" and y_col in _DF.columns and y_col != "")
    cols_needed = list(dict.fromkeys([c for c in [x_col, y_col if use_y else None, hue_col] if c]))
    plot_df = _DF[cols_needed].copy()

    if meta["x"] == "num":
        plot_df[x_col] = pd.to_numeric(plot_df[x_col], errors="coerce")
    else:
        plot_df[x_col] = plot_df[x_col].map(lambda v: np.nan if pd.isna(v) else str(v))

    if use_y:
        plot_df[y_col] = pd.to_numeric(plot_df[y_col], errors="coerce")
    if hue_col:
        plot_df[hue_col] = plot_df[hue_col].map(lambda v: np.nan if pd.isna(v) else str(v))

    plot_df = plot_df.dropna()
    if len(plot_df) == 0:
        raise ValueError("所選欄位組合沒有有效的非缺失資料可繪製。")

    # Category order (custom order supported for categorical X)
    cat_order = None
    if meta["x"] == "cat":
        uniq_cats = sorted(plot_df[x_col].unique())
        req_order = cfg.get("cat_order") or []
        if isinstance(req_order, list) and len(req_order) > 0:
            ordered = [c for c in req_order if c in uniq_cats]
            for c in uniq_cats:
                if c not in ordered:
                    ordered.append(c)
            cat_order = ordered
        else:
            cat_order = uniq_cats

    hue_order = sorted(plot_df[hue_col].unique()) if hue_col else None
    if hue_col:
        n_groups = max(1, len(hue_order))
    elif meta["x"] == "cat":
        n_groups = max(1, len(cat_order))
    else:
        n_groups = 1
    palette = _resolve_palette(palette_name, n_colors=n_groups)

    # ---------------- Figure-Level Plotters (lmplot, catplot, displot, relplot, jointplot) ----------------
    if is_figure_level:
        aspect = round(fig_w / max(1.0, fig_h), 2)
        if chart_type == "lmplot":
            g = sns.lmplot(
                data=plot_df, x=x_col, y=y_col, hue=hue_col,
                hue_order=hue_order, palette=palette if hue_col else None,
                height=fig_h, aspect=aspect, ci=95 if bool(cfg.get("scatter_reg", True)) else None,
            )
        elif chart_type == "catplot":
            cat_kind = cfg.get("catplot_kind", "box")
            kw = dict(data=plot_df, x=x_col, y=y_col, kind=cat_kind, order=cat_order, height=fig_h, aspect=aspect)
            if hue_col:
                kw.update(hue=hue_col, hue_order=hue_order, palette=palette)
            else:
                kw.update(hue=x_col, palette=palette, legend=False)
            g = sns.catplot(**kw)
        elif chart_type == "displot":
            dis_kind = cfg.get("displot_kind", "hist")
            kw = dict(data=plot_df, x=x_col, kind=dis_kind, height=fig_h, aspect=aspect)
            if hue_col:
                kw.update(hue=hue_col, hue_order=hue_order, palette=palette)
            else:
                kw.update(color=palette[0])
            g = sns.displot(**kw)
        elif chart_type == "relplot":
            rel_kind = cfg.get("relplot_kind", "scatter")
            kw = dict(data=plot_df, x=x_col, y=y_col, kind=rel_kind, height=fig_h, aspect=aspect)
            if hue_col:
                kw.update(hue=hue_col, hue_order=hue_order, palette=palette)
            else:
                kw.update(color=palette[0])
            g = sns.relplot(**kw)
        elif chart_type == "jointplot":
            j_kind = cfg.get("jointplot_kind", "scatter")
            kw = dict(data=plot_df, x=x_col, y=y_col, kind=j_kind, height=max(4.5, fig_h))
            if hue_col and j_kind in ("scatter", "kde", "hist"):
                kw.update(hue=hue_col, hue_order=hue_order, palette=palette)
            elif not hue_col:
                kw.update(color=palette[0])
            g = sns.jointplot(**kw)
        else:
            raise ValueError(f"未支援的 Figure-level 繪圖：{chart_type}")

        fig = g.figure
        fig.patch.set_facecolor("white")
        title_str = (cfg.get("title") or "").strip()
        if title_str:
            fig.suptitle(title_str, fontsize=title_size, fontweight="bold", y=1.02)
        return fig

    # ---------------- Axes-Level Plotters ----------------
    fig, ax = plt.subplots(figsize=(fig_w, fig_h), dpi=150)
    fig.patch.set_facecolor("#FFFFFF")
    ax.set_facecolor("#FFFFFF")

    if chart_type == "barplot":
        est_name = cfg.get("bar_estimator", "mean")
        estimator = np.median if est_name == "median" else np.mean
        eb_type = cfg.get("bar_errorbar", "ci95")
        eb_map = {"ci95": ("ci", 95), "se": "se", "sd": "sd", "none": None}
        errorbar = eb_map.get(eb_type, ("ci", 95))
        capsize = float(cfg.get("bar_capsize", 0.15))
        err_lw = float(cfg.get("bar_err_lw", 1.5))
        bar_w = float(cfg.get("bar_width", 0.65))
        bar_fill = bool(cfg.get("bar_fill", True))
        bar_hatch = cfg.get("bar_hatch", "")
        show_points = bool(cfg.get("bar_points", False))
        show_values = bool(cfg.get("bar_values", True))

        bar_kw = dict(
            data=plot_df, x=x_col, y=y_col, order=cat_order,
            estimator=estimator, errorbar=errorbar, capsize=capsize,
            err_kws={"linewidth": err_lw, "color": "#0F172A"},
            width=bar_w, linewidth=1.2, ax=ax,
        )
        if bar_fill:
            bar_kw["fill"] = True
            bar_kw["edgecolor"] = "#0F172A"
            if hue_col:
                bar_kw.update(hue=hue_col, hue_order=hue_order, palette=palette)
            else:
                bar_kw.update(hue=x_col, palette=palette, legend=False)
        else:
            bar_kw["fill"] = False
            bar_kw["edgecolor"] = "black"
            if hue_col:
                bar_kw.update(hue=hue_col, hue_order=hue_order, palette=["black"] * len(hue_order))

        sns.barplot(**bar_kw)

        if bar_hatch:
            for patch in ax.patches:
                patch.set_hatch(bar_hatch)

        if show_points:
            pt_kw = dict(data=plot_df, x=x_col, y=y_col, order=cat_order, color="#0F172A", alpha=0.45, size=3.8, jitter=0.14, ax=ax)
            if hue_col:
                pt_kw.update(hue=hue_col, hue_order=hue_order, dodge=True, legend=False)
            sns.stripplot(**pt_kw)

        if show_values:
            y_span = max(1e-6, ax.get_ylim()[1] - ax.get_ylim()[0])
            offset = y_span * 0.042
            err_lines = list(ax.lines)
            for patch in ax.patches:
                h = patch.get_height()
                if not math.isnan(h) and abs(h) > 0:
                    cx = patch.get_x() + patch.get_width() / 2.0
                    tol = max(0.08, patch.get_width() * 0.45)
                    anchor_y = h
                    for ln in err_lines:
                        xdata = np.asarray(ln.get_xdata(), dtype=float)
                        ydata = np.asarray(ln.get_ydata(), dtype=float)
                        if len(xdata) > 0 and np.all(np.abs(xdata - cx) <= tol):
                            anchor_y = max(anchor_y, float(np.nanmax(ydata))) if h >= 0 else min(anchor_y, float(np.nanmin(ydata)))
                    ax.text(
                        cx, anchor_y + offset if h >= 0 else anchor_y - offset, f"{h:.2f}",
                        ha="center", va="bottom" if h >= 0 else "top",
                        fontsize=max(8.5, tick_size - 0.5), color="#0F172A", fontweight="bold",
                        bbox=dict(boxstyle="round,pad=0.14", facecolor="white", edgecolor="none", alpha=0.82), zorder=6,
                    )

        # Significance brackets
        brackets = cfg.get("bar_brackets") or []
        _draw_sig_brackets(ax, plot_df, x_col, cat_order, brackets)

    elif chart_type == "boxplot":
        box_width = float(cfg.get("box_width", 0.55))
        show_means = bool(cfg.get("box_mean", False))
        notch = bool(cfg.get("box_notch", False))
        show_points = bool(cfg.get("box_points", True))
        meanprops = {"marker": "D", "markerfacecolor": "#FFFFFF", "markeredgecolor": "#0F172A", "markersize": 6, "markeredgewidth": 1.2}
        kw = dict(data=plot_df, x=x_col, y=y_col, order=cat_order, width=box_width, notch=notch, showmeans=show_means, meanprops=meanprops, linewidth=1.25, fliersize=0 if show_points else 4, ax=ax)
        if hue_col:
            kw.update(hue=hue_col, hue_order=hue_order, palette=palette)
        else:
            kw.update(hue=x_col, palette=palette, legend=False)
        sns.boxplot(**kw)
        if show_points:
            pt_kw = dict(data=plot_df, x=x_col, y=y_col, order=cat_order, color="#0F172A", alpha=0.45, size=3.8, jitter=0.18, ax=ax)
            if hue_col:
                pt_kw.update(hue=hue_col, hue_order=hue_order, dodge=True, legend=False)
            sns.stripplot(**pt_kw)

    elif chart_type in ("violinplot", "boxenplot", "stripplot", "swarmplot", "pointplot"):
        kw = dict(data=plot_df, x=x_col, y=y_col, order=cat_order, ax=ax)
        if hue_col:
            kw.update(hue=hue_col, hue_order=hue_order, palette=palette)
        else:
            kw.update(hue=x_col, palette=palette, legend=False)
        if chart_type == "violinplot":
            kw["inner"] = cfg.get("violin_inner", "box")
        elif chart_type in ("stripplot", "swarmplot") and hue_col:
            kw["dodge"] = True
        elif chart_type == "pointplot":
            kw["errorbar"] = ("ci", 95)
            kw["capsize"] = 0.12
        plot_fn(**kw)

    elif chart_type == "countplot":
        kw = dict(data=plot_df, x=x_col, order=cat_order, edgecolor="#0F172A", linewidth=0.9, ax=ax)
        if hue_col:
            kw.update(hue=hue_col, hue_order=hue_order, palette=palette)
        else:
            kw.update(hue=x_col, palette=palette, legend=False)
        sns.countplot(**kw)

    elif chart_type in ("histplot", "kdeplot", "ecdfplot", "rugplot"):
        kw = dict(data=plot_df, x=x_col, ax=ax)
        if use_y and chart_type != "ecdfplot":
            kw["y"] = y_col
        if hue_col:
            kw.update(hue=hue_col, hue_order=hue_order, palette=palette)
        else:
            kw["color"] = palette[0]
        if chart_type == "histplot":
            kw["kde"] = bool(cfg.get("hist_kde", True))
            bins_v = cfg.get("hist_bins", "")
            if str(bins_v).strip().isdigit():
                kw["bins"] = int(bins_v)
        elif chart_type == "kdeplot":
            kw["fill"] = bool(cfg.get("kde_fill", True))
            kw["alpha"] = 0.35
        plot_fn(**kw)

    elif chart_type in ("scatterplot", "lineplot"):
        pt_size = float(cfg.get("scatter_size", 55))
        pt_alpha = float(cfg.get("scatter_alpha", 0.8))
        show_reg = bool(cfg.get("scatter_reg", True)) if chart_type == "scatterplot" else False
        show_annot = bool(cfg.get("scatter_annot", True)) if chart_type == "scatterplot" else False

        if hue_col:
            kw = dict(data=plot_df, x=x_col, y=y_col, hue=hue_col, hue_order=hue_order, palette=palette, ax=ax)
            if chart_type == "scatterplot":
                kw.update(s=pt_size, alpha=pt_alpha, edgecolor="white", linewidth=0.5)
            else:
                kw.update(linewidth=2.0, marker="o")
            plot_fn(**kw)
            if show_reg:
                sns.regplot(data=plot_df, x=x_col, y=y_col, scatter=False, color="#334155", line_kws={"linewidth": 1.8, "linestyle": "--"}, ci=95, ax=ax)
        else:
            if chart_type == "scatterplot" and show_reg:
                sns.regplot(data=plot_df, x=x_col, y=y_col, color=palette[0], scatter_kws={"s": pt_size, "alpha": pt_alpha, "edgecolor": "white", "linewidth": 0.5}, line_kws={"linewidth": 2.0}, ci=95, ax=ax)
            else:
                kw = dict(data=plot_df, x=x_col, y=y_col, color=palette[0], ax=ax)
                if chart_type == "scatterplot":
                    kw.update(s=pt_size, alpha=pt_alpha, edgecolor="white", linewidth=0.5)
                else:
                    kw.update(linewidth=2.2, marker="o")
                plot_fn(**kw)

        if show_annot and len(plot_df) >= 3:
            xv = plot_df[x_col].to_numpy(dtype=float)
            yv = plot_df[y_col].to_numpy(dtype=float)
            if np.std(xv, ddof=1) > 0 and np.std(yv, ddof=1) > 0:
                res = stats.pearsonr(xv, yv)
                r_val, p_val = float(res.statistic), float(res.pvalue)
                p_txt = "p < 0.0001" if p_val < 0.0001 else ("p < 0.001" if p_val < 0.001 else f"p = {p_val:.4f}")
                ax.text(
                    0.03, 0.96, f"Pearson r = {r_val:.3f}\n{p_txt} (n = {len(plot_df)})",
                    transform=ax.transAxes, va="top", ha="left", fontsize=max(8.5, tick_size),
                    bbox=dict(boxstyle="round,pad=0.4", facecolor="white", edgecolor="#CBD5E1", alpha=0.9),
                )

    elif chart_type in ("regplot", "residplot"):
        kw = dict(data=plot_df, x=x_col, y=y_col, color=palette[0], scatter_kws={"s": float(cfg.get("scatter_size", 55)), "alpha": float(cfg.get("scatter_alpha", 0.8))}, ax=ax)
        plot_fn(**kw)

    # ---------------- Titles, Labels & Typography ----------------
    title_str = (cfg.get("title") or "").strip()
    if title_str == "":
        title_str = f"{y_col} by {x_col}" if use_y else f"{meta['label'].split(' ')[0]} of {x_col}"
    xlabel_str = (cfg.get("xlabel") or "").strip() or x_col
    ylabel_str = (cfg.get("ylabel") or "").strip() or (y_col if use_y else ("Count" if chart_type in ("countplot", "histplot") else "Density"))

    if title_str:
        ax.set_title(title_str, fontsize=title_size, fontweight="bold", pad=12)
    ax.set_xlabel(xlabel_str, fontsize=label_size, fontweight="bold", labelpad=8)
    ax.set_ylabel(ylabel_str, fontsize=label_size, fontweight="bold", labelpad=8)
    ax.tick_params(axis="both", which="major", labelsize=tick_size)

    # ---------------- Axis Limits & Ticks ----------------
    def _parse_float(val):
        if val is None or str(val).strip() == "":
            return None
        try:
            return float(val)
        except ValueError:
            return None

    ymin = _parse_float(cfg.get("ymin"))
    ymax = _parse_float(cfg.get("ymax"))
    ystep = _parse_float(cfg.get("ystep"))
    xmin = _parse_float(cfg.get("xmin"))
    xmax = _parse_float(cfg.get("xmax"))
    xstep = _parse_float(cfg.get("xstep"))
    xrot = float(cfg.get("xrot", 0))

    if ymin is not None or ymax is not None:
        cur_ymin, cur_ymax = ax.get_ylim()
        lo = ymin if ymin is not None else cur_ymin
        hi = ymax if ymax is not None else cur_ymax
        if hi > lo:
            ax.set_ylim(lo, hi)

    if ystep is not None and ystep > 0:
        cur_lo, cur_hi = ax.get_ylim()
        if (cur_hi - cur_lo) / ystep <= 200:
            ax.yaxis.set_major_locator(ticker.MultipleLocator(ystep))

    if meta["x"] == "num":
        if xmin is not None or xmax is not None:
            cur_xmin, cur_xmax = ax.get_xlim()
            lo = xmin if xmin is not None else cur_xmin
            hi = xmax if xmax is not None else cur_xmax
            if hi > lo:
                ax.set_xlim(lo, hi)
        if xstep is not None and xstep > 0:
            cur_lo, cur_hi = ax.get_xlim()
            if (cur_hi - cur_lo) / xstep <= 200:
                ax.xaxis.set_major_locator(ticker.MultipleLocator(xstep))

    if xrot != 0:
        ha = "right" if xrot in (30, 45, 60) else "center"
        plt.setp(ax.get_xticklabels(), rotation=xrot, ha=ha)

    # ---------------- Grid, Spines & Legend ----------------
    if bool(cfg.get("ygrid", True)) and style_name in ("ticks", "white"):
        ax.yaxis.grid(True, linestyle="--", linewidth=0.6, alpha=0.45, color="#94A3B8")
        ax.set_axisbelow(True)

    if bool(cfg.get("despine", True)):
        sns.despine(ax=ax, top=True, right=True)

    legend_pos = cfg.get("legend_pos", "best")
    leg = ax.get_legend()
    if leg is not None:
        if legend_pos == "none":
            leg.remove()
        elif legend_pos == "outside":
            ax.legend(
                title=hue_col, fontsize=legend_size, title_fontsize=legend_size,
                frameon=False, bbox_to_anchor=(1.02, 1.0), loc="upper left",
            )
        else:
            ax.legend(
                title=hue_col, fontsize=legend_size, title_fontsize=legend_size,
                frameon=True, framealpha=0.9, edgecolor="#E2E8F0", loc=legend_pos,
            )

    fig.tight_layout()
    return fig


def render_plot_preview(config_json):
    """Render plot as base64 PNG for instant UI preview."""
    try:
        cfg = json.loads(config_json) if isinstance(config_json, str) else config_json
        fig = _build_figure(cfg)
        buf = io.BytesIO()
        fig.savefig(buf, format="png", dpi=150, bbox_inches="tight", facecolor="white")
        plt.close(fig)
        b64 = base64.b64encode(buf.getvalue()).decode("ascii")
        return _to_json({
            "ok": True,
            "image_data_url": f"data:image/png;base64,{b64}",
        })
    except Exception as exc:
        plt.close("all")
        return _to_json({"ok": False, "error": str(exc)})


def export_plot_file(config_json, fmt="png"):
    """Export publication-grade high-DPI PNG (base64) or editable SVG (UTF-8 string)."""
    try:
        cfg = json.loads(config_json) if isinstance(config_json, str) else config_json
        fig = _build_figure(cfg)
        dpi = int(cfg.get("dpi", 300))

        if fmt == "svg":
            buf = io.StringIO()
            fig.savefig(buf, format="svg", bbox_inches="tight", facecolor="white")
            plt.close(fig)
            return _to_json({"ok": True, "format": "svg", "content": buf.getvalue()})
        else:
            buf = io.BytesIO()
            fig.savefig(buf, format="png", dpi=dpi, bbox_inches="tight", facecolor="white")
            plt.close(fig)
            b64 = base64.b64encode(buf.getvalue()).decode("ascii")
            return _to_json({"ok": True, "format": "png", "content_b64": b64})
    except Exception as exc:
        plt.close("all")
        return _to_json({"ok": False, "error": str(exc)})


# ============================================================
# 4. Paired Parametric & Non-Parametric Tests
# ============================================================
def run_paired_ttest(col1, col2, alternative="two-sided"):
    """Paired-samples t-test (parametric)."""
    if _DF is None:
        return _to_json({"error": "尚未載入資料集"})
    if col1 not in _DF.columns or col2 not in _DF.columns:
        return _to_json({"error": "請選擇有效的配對變數。"})
    if col1 == col2:
        return _to_json({"error": "配對變數 1 與變數 2 不可相同。"})

    sub = pd.DataFrame({
        "x1": pd.to_numeric(_DF[col1], errors="coerce"),
        "x2": pd.to_numeric(_DF[col2], errors="coerce"),
    }).dropna()
    n = len(sub)
    if n < 2:
        return _to_json({"error": f"有效配對樣本數不足（n = {n}），至少需要 2 對觀測值。"})

    x1 = sub["x1"].to_numpy(dtype=float)
    x2 = sub["x2"].to_numpy(dtype=float)
    diff = x1 - x2
    sd_diff = float(np.std(diff, ddof=1))
    if sd_diff == 0:
        return _to_json({"error": "兩組配對差值全為 0，無法執行 Paired t-test。"})

    res = stats.ttest_rel(x1, x2, alternative=alternative)
    t_stat = float(res.statistic)
    p_val = float(res.pvalue)
    df_t = n - 1
    mean_diff = float(np.mean(diff))
    se_diff = sd_diff / math.sqrt(n)
    t_crit = float(stats.t.ppf(0.975, df=df_t))
    ci_low = mean_diff - t_crit * se_diff
    ci_high = mean_diff + t_crit * se_diff
    cohens_dz = mean_diff / sd_diff

    sw_w = sw_p = None
    if 3 <= n <= 5000:
        sw = stats.shapiro(diff)
        sw_w, sw_p = float(sw.statistic), float(sw.pvalue)

    sig_word = "顯著差異" if p_val < 0.05 else "無顯著差異"
    apa = (
        f"Paired-samples t-test 顯示，{col1} (M = {np.mean(x1):.3f}, SD = {np.std(x1, ddof=1):.3f}) 與 "
        f"{col2} (M = {np.mean(x2):.3f}, SD = {np.std(x2, ddof=1):.3f}) 之間達{sig_word}："
        f"t({df_t}) = {t_stat:.4f}, p = {_fmt_p(p_val)}, "
        f"Mean Diff = {mean_diff:.3f} (95% CI [{ci_low:.3f}, {ci_high:.3f}]), Cohen's dz = {cohens_dz:.3f} (n = {n})。"
    )

    return _to_json({
        "test": "paired_ttest",
        "col1": col1,
        "col2": col2,
        "n": n,
        "df": df_t,
        "t_stat": t_stat,
        "p_value": p_val,
        "p_formatted": _fmt_p(p_val),
        "stars": _sig_stars(p_val),
        "mean_diff": mean_diff,
        "sd_diff": sd_diff,
        "se_diff": se_diff,
        "ci95_low": ci_low,
        "ci95_high": ci_high,
        "cohens_dz": cohens_dz,
        "shapiro_w": sw_w,
        "shapiro_p": sw_p,
        "groups": [
            {"name": col1, "n": n, "mean": float(np.mean(x1)), "sd": float(np.std(x1, ddof=1)), "se": float(np.std(x1, ddof=1) / math.sqrt(n))},
            {"name": col2, "n": n, "mean": float(np.mean(x2)), "sd": float(np.std(x2, ddof=1)), "se": float(np.std(x2, ddof=1) / math.sqrt(n))},
        ],
        "apa": apa,
    })


def run_mann_whitney(outcome_col, group_col, g1, g2, alternative="two-sided"):
    """Independent two-sample Mann-Whitney U test (non-parametric)."""
    if _DF is None:
        return _to_json({"error": "尚未載入資料集"})
    if outcome_col not in _DF.columns or group_col not in _DF.columns:
        return _to_json({"error": "請選擇有效的依變數與分組變數。"})
    if str(g1) == str(g2):
        return _to_json({"error": "組別 1 與組別 2 不可相同。"})

    sub = _DF[[outcome_col, group_col]].dropna()
    sub_g = sub[group_col].astype(str)
    x1 = pd.to_numeric(sub.loc[sub_g == str(g1), outcome_col], errors="coerce").dropna().to_numpy(dtype=float)
    x2 = pd.to_numeric(sub.loc[sub_g == str(g2), outcome_col], errors="coerce").dropna().to_numpy(dtype=float)

    n1, n2 = len(x1), len(x2)
    if n1 < 1 or n2 < 1:
        return _to_json({"error": "每組至少需有 1 筆有效數值觀測。"})

    res = stats.mannwhitneyu(x1, x2, alternative=alternative, method="auto")
    u_stat = float(res.statistic)
    p_val = float(res.pvalue)

    # Tie-corrected Z-statistic (matches SPSS Mann-Whitney)
    combined = np.concatenate([x1, x2])
    N = n1 + n2
    ranks = stats.rankdata(combined)
    r1_sum = float(np.sum(ranks[:n1]))
    mean_rank1 = r1_sum / n1
    mean_rank2 = float(np.sum(ranks[n1:])) / n2

    _, counts = np.unique(combined, return_counts=True)
    tie_corr = float(np.sum(counts ** 3 - counts))
    sigma_u = math.sqrt((n1 * n2 / 12.0) * ((N + 1.0) - tie_corr / (N * (N - 1.0)))) if N > 1 else 0.0
    mu_u = n1 * n2 / 2.0
    z_stat = ((u_stat - mu_u) / sigma_u) if sigma_u > 0 else 0.0

    # Rank-biserial correlation & r = |Z|/sqrt(N)
    rank_biserial = (2.0 * u_stat / (n1 * n2)) - 1.0
    effect_r = abs(z_stat) / math.sqrt(N)

    q1_1, med1, q3_1 = np.percentile(x1, [25, 50, 75])
    q1_2, med2, q3_2 = np.percentile(x2, [25, 50, 75])

    sig_word = "顯著差異" if p_val < 0.05 else "無顯著差異"
    apa = (
        f"Mann-Whitney U 無母數檢定顯示，{outcome_col} 在 {g1} "
        f"(Mdn = {med1:.3f}, IQR = {q3_1 - q1_1:.3f}, n = {n1}) 與 {g2} "
        f"(Mdn = {med2:.3f}, IQR = {q3_2 - q1_2:.3f}, n = {n2}) 之間達{sig_word}："
        f"U = {u_stat:.1f}, Z = {z_stat:.4f}, p = {_fmt_p(p_val)}, r = {effect_r:.3f}。"
    )

    return _to_json({
        "test": "mann_whitney",
        "outcome_col": outcome_col,
        "group_col": group_col,
        "alternative": alternative,
        "u_stat": u_stat,
        "z_stat": z_stat,
        "p_value": p_val,
        "p_formatted": _fmt_p(p_val),
        "stars": _sig_stars(p_val),
        "rank_biserial": rank_biserial,
        "effect_r": effect_r,
        "groups": [
            {"name": str(g1), "n": n1, "median": float(med1), "q1": float(q1_1), "q3": float(q3_1), "iqr": float(q3_1 - q1_1), "mean_rank": mean_rank1},
            {"name": str(g2), "n": n2, "median": float(med2), "q1": float(q1_2), "q3": float(q3_2), "iqr": float(q3_2 - q1_2), "mean_rank": mean_rank2},
        ],
        "apa": apa,
    })


def run_wilcoxon_signed(col1, col2, alternative="two-sided"):
    """Wilcoxon signed-rank test for paired samples (non-parametric)."""
    if _DF is None:
        return _to_json({"error": "尚未載入資料集"})
    if col1 not in _DF.columns or col2 not in _DF.columns:
        return _to_json({"error": "請選擇有效的配對變數。"})
    if col1 == col2:
        return _to_json({"error": "配對變數 1 與變數 2 不可相同。"})

    sub = pd.DataFrame({
        "x1": pd.to_numeric(_DF[col1], errors="coerce"),
        "x2": pd.to_numeric(_DF[col2], errors="coerce"),
    }).dropna()
    n = len(sub)
    if n < 2:
        return _to_json({"error": f"有效配對樣本數不足（n = {n}）。"})

    x1 = sub["x1"].to_numpy(dtype=float)
    x2 = sub["x2"].to_numpy(dtype=float)
    diff = x1 - x2
    nz = diff[diff != 0]
    if len(nz) == 0:
        return _to_json({"error": "所有配對差值皆為 0，無法執行 Wilcoxon 符號等級檢定。"})

    res = stats.wilcoxon(x1, x2, zero_method="wilcox", alternative=alternative)
    w_stat = float(res.statistic)
    p_val = float(res.pvalue)

    n_nz = len(nz)
    # Normal approximation Z for effect size r = |Z| / sqrt(n)
    ranks = stats.rankdata(np.abs(nz))
    r_plus = float(np.sum(ranks[nz > 0]))
    mu_w = n_nz * (n_nz + 1.0) / 4.0
    _, counts = np.unique(np.abs(nz), return_counts=True)
    tie_term = float(np.sum(counts ** 3 - counts))
    var_w = (n_nz * (n_nz + 1.0) * (2.0 * n_nz + 1.0) - 0.5 * tie_term) / 24.0
    z_stat = ((r_plus - mu_w) / math.sqrt(var_w)) if var_w > 0 else 0.0
    effect_r = abs(z_stat) / math.sqrt(n)

    q1_1, med1, q3_1 = np.percentile(x1, [25, 50, 75])
    q1_2, med2, q3_2 = np.percentile(x2, [25, 50, 75])
    med_diff = float(np.median(diff))

    sig_word = "顯著差異" if p_val < 0.05 else "無顯著差異"
    apa = (
        f"Wilcoxon signed-rank test 顯示，{col1} (Mdn = {med1:.3f}, IQR = {q3_1 - q1_1:.3f}) 與 "
        f"{col2} (Mdn = {med2:.3f}, IQR = {q3_2 - q1_2:.3f}) 之間達{sig_word}："
        f"W = {w_stat:.1f}, Z = {z_stat:.4f}, p = {_fmt_p(p_val)}, r = {effect_r:.3f} (n = {n})。"
    )

    return _to_json({
        "test": "wilcoxon_signed",
        "col1": col1,
        "col2": col2,
        "n": n,
        "n_nonzero": n_nz,
        "w_stat": w_stat,
        "z_stat": z_stat,
        "p_value": p_val,
        "p_formatted": _fmt_p(p_val),
        "stars": _sig_stars(p_val),
        "med_diff": med_diff,
        "effect_r": effect_r,
        "groups": [
            {"name": col1, "n": n, "median": float(med1), "q1": float(q1_1), "q3": float(q3_1), "iqr": float(q3_1 - q1_1)},
            {"name": col2, "n": n, "median": float(med2), "q1": float(q1_2), "q3": float(q3_2), "iqr": float(q3_2 - q1_2)},
        ],
        "apa": apa,
    })


def run_kruskal_wallis(outcome_col, group_col, run_dunn=True):
    """Kruskal-Wallis H test + Dunn's post-hoc test with Bonferroni adjustment."""
    if _DF is None:
        return _to_json({"error": "尚未載入資料集"})
    if outcome_col not in _DF.columns or group_col not in _DF.columns:
        return _to_json({"error": "請選擇有效的依變數與分組因子。"})

    sub = _DF[[outcome_col, group_col]].dropna()
    sub[outcome_col] = pd.to_numeric(sub[outcome_col], errors="coerce")
    sub = sub.dropna()
    sub[group_col] = sub[group_col].astype(str)

    group_names = sorted(sub[group_col].unique())
    arrays = []
    valid_names = []
    for name in group_names:
        vals = sub.loc[sub[group_col] == name, outcome_col].to_numpy(dtype=float)
        if len(vals) >= 1:
            arrays.append(vals)
            valid_names.append(name)

    k = len(arrays)
    if k < 2:
        return _to_json({"error": "Kruskal-Wallis 檢定至少需要 2 個有效組別。"})

    h_stat, p_val = stats.kruskal(*arrays)
    h_stat, p_val = float(h_stat), float(p_val)

    all_vals = np.concatenate(arrays)
    N = len(all_vals)
    df_kw = k - 1
    epsilon_sq = max(0.0, (h_stat - k + 1.0) / (N - k)) if N > k else 0.0

    # Ranks for group mean ranks & Dunn's test
    all_ranks = stats.rankdata(all_vals)
    _, tie_counts = np.unique(all_vals, return_counts=True)
    tie_factor = float(np.sum(tie_counts ** 3 - tie_counts)) / (12.0 * (N - 1.0)) if N > 1 else 0.0
    base_var = (N * (N + 1.0) / 12.0) - tie_factor

    group_summaries = []
    mean_ranks = []
    offset = 0
    for name, arr in zip(valid_names, arrays):
        n_i = len(arr)
        r_slice = all_ranks[offset:offset + n_i]
        offset += n_i
        mr = float(np.mean(r_slice))
        mean_ranks.append(mr)
        q1, med, q3 = np.percentile(arr, [25, 50, 75])
        group_summaries.append({
            "name": name, "n": n_i, "median": float(med),
            "q1": float(q1), "q3": float(q3), "iqr": float(q3 - q1),
            "mean_rank": mr,
        })

    # Dunn's post-hoc pairwise comparisons (Bonferroni-adjusted)
    dunn_rows = []
    if run_dunn and k >= 2 and base_var > 0:
        n_pairs = k * (k - 1) // 2
        for i in range(k):
            for j in range(i + 1, k):
                n_i, n_j = len(arrays[i]), len(arrays[j])
                se_ij = math.sqrt(base_var * (1.0 / n_i + 1.0 / n_j))
                z_ij = (mean_ranks[i] - mean_ranks[j]) / se_ij
                p_raw = float(2.0 * stats.norm.sf(abs(z_ij)))
                p_bonf = min(1.0, p_raw * n_pairs)
                dunn_rows.append({
                    "group1": valid_names[i],
                    "group2": valid_names[j],
                    "rank_diff": mean_ranks[i] - mean_ranks[j],
                    "z_stat": z_ij,
                    "p_raw": p_raw,
                    "p_adj": p_bonf,
                    "p_formatted": _fmt_p(p_bonf),
                    "stars": _sig_stars(p_bonf),
                })

    sig_word = "顯著差異" if p_val < 0.05 else "無顯著差異"
    apa = (
        f"Kruskal-Wallis H 無母數檢定顯示，{outcome_col} 在 {group_col} 各組間達{sig_word}："
        f"H({df_kw}) = {h_stat:.4f}, p = {_fmt_p(p_val)}, ε² = {epsilon_sq:.4f} (N = {N})。"
    )

    return _to_json({
        "test": "kruskal_wallis",
        "outcome_col": outcome_col,
        "group_col": group_col,
        "k": k,
        "N": N,
        "df": df_kw,
        "h_stat": h_stat,
        "p_value": p_val,
        "p_formatted": _fmt_p(p_val),
        "stars": _sig_stars(p_val),
        "epsilon_sq": epsilon_sq,
        "groups": group_summaries,
        "dunn_posthoc": dunn_rows,
        "apa": apa,
    })


def run_correlation(method="pearson", mode="pairwise", x_col="", y_col="", matrix_cols_json="[]"):
    """Unified Pearson (parametric), Spearman & Kendall tau-b (non-parametric) correlation analysis."""
    if method == "pearson":
        return run_pearson(mode=mode, x_col=x_col, y_col=y_col, matrix_cols_json=matrix_cols_json)

    if _DF is None:
        return _to_json({"error": "尚未載入資料集"})

    is_kendall = (method == "kendall")
    method_label = "Kendall's τ-b 等級相關" if is_kendall else "Spearman 等級相關"
    sym = "τ" if is_kendall else "ρ"

    if mode == "pairwise":
        if x_col not in _DF.columns or y_col not in _DF.columns:
            return _to_json({"error": "請選擇有效的數值變數 X 與 Y。"})
        if x_col == y_col:
            return _to_json({"error": "變數 X 與變數 Y 不可相同。"})

        sub = pd.DataFrame({
            "x": pd.to_numeric(_DF[x_col], errors="coerce"),
            "y": pd.to_numeric(_DF[y_col], errors="coerce"),
        }).dropna()
        n = len(sub)
        if n < 3:
            return _to_json({"error": f"有效配對樣本數不足（n = {n}），至少需要 3 對觀測值。"})

        x = sub["x"].to_numpy(dtype=float)
        y = sub["y"].to_numpy(dtype=float)
        if np.std(x, ddof=1) == 0 or np.std(y, ddof=1) == 0:
            return _to_json({"error": f"其中一個變數為常數，無法計算 {method_label} 係數。"})

        if is_kendall:
            res = stats.kendalltau(x, y, variant="b")
            r = float(res.statistic)
            p_val = float(res.pvalue)
            df_corr = n - 2
            t_stat = None
            ci_low = ci_high = None
        else:
            res = stats.spearmanr(x, y)
            r = float(res.statistic)
            p_val = float(res.pvalue)
            df_corr = n - 2
            t_stat = (r * math.sqrt(df_corr / max(1e-15, 1.0 - r ** 2))) if abs(r) < 1.0 else float("inf")

            # Bonett-Wright 95% CI for Spearman's rho
            if n >= 4 and abs(r) < 1.0:
                z = math.atanh(r)
                se_z = math.sqrt((1.0 + (r ** 2) / 2.0) / (n - 3))
                z_crit = float(stats.norm.ppf(0.975))
                ci_low = math.tanh(z - z_crit * se_z)
                ci_high = math.tanh(z + z_crit * se_z)
            else:
                ci_low = ci_high = None

        direction = "正相關" if r > 0 else "負相關"
        abs_r = abs(r)
        strength = "極強" if abs_r >= 0.8 else ("強" if abs_r >= 0.6 else ("中等" if abs_r >= 0.4 else ("弱" if abs_r >= 0.2 else "極弱")))
        sig_word = "達統計顯著" if p_val < 0.05 else "未達統計顯著"
        ci_str = f", 95% CI [{ci_low:.3f}, {ci_high:.3f}]" if ci_low is not None else ""

        apa = (
            f"{method_label}分析顯示，{x_col} 與 {y_col} 呈{strength}{direction}且{sig_word}："
            f"{sym} = {r:.4f}, p = {_fmt_p(p_val)}{ci_str}（n = {n}）。"
        )

        return _to_json({
            "test": "kendall_pairwise" if is_kendall else "spearman_pairwise",
            "x_col": x_col,
            "y_col": y_col,
            "n": n,
            "r": r,
            "r_sq": r ** 2,
            "t_stat": t_stat,
            "df": df_corr,
            "p_value": p_val,
            "p_formatted": _fmt_p(p_val),
            "stars": _sig_stars(p_val),
            "ci95_low": ci_low,
            "ci95_high": ci_high,
            "apa": apa,
        })

    # Spearman / Kendall Matrix
    cols = json.loads(matrix_cols_json) if isinstance(matrix_cols_json, str) else list(matrix_cols_json)
    cols = [c for c in cols if c in _DF.columns and _COL_TYPES.get(c) == "numeric"]
    if len(cols) < 2:
        return _to_json({"error": "相關矩陣至少需勾選 2 個數值欄位。"})

    matrix = []
    for c1 in cols:
        row_cells = []
        for c2 in cols:
            if c1 == c2:
                n_val = int(pd.to_numeric(_DF[c1], errors="coerce").notna().sum())
                row_cells.append({"r": 1.0, "p": None, "p_formatted": "—", "stars": "", "n": n_val, "diag": True})
            else:
                pair = pd.DataFrame({
                    "a": pd.to_numeric(_DF[c1], errors="coerce"),
                    "b": pd.to_numeric(_DF[c2], errors="coerce"),
                }).dropna()
                n_pair = len(pair)
                if n_pair >= 3 and pair["a"].std(ddof=1) > 0 and pair["b"].std(ddof=1) > 0:
                    res = stats.kendalltau(pair["a"], pair["b"], variant="b") if is_kendall else stats.spearmanr(pair["a"], pair["b"])
                    rv, pv = float(res.statistic), float(res.pvalue)
                    row_cells.append({
                        "r": rv, "p": pv, "p_formatted": _fmt_p(pv),
                        "stars": _sig_stars(pv), "n": n_pair, "diag": False
                    })
                else:
                    row_cells.append({"r": None, "p": None, "p_formatted": "NA", "stars": "", "n": n_pair, "diag": False})
        matrix.append({"variable": c1, "cells": row_cells})

    return _to_json({
        "test": "kendall_matrix" if is_kendall else "spearman_matrix",
        "columns": cols,
        "matrix": matrix,
    })


# ============================================================
# 5. Survival Analysis: Kaplan-Meier (Overall Survival) & Cox PH
# ============================================================
def _prepare_survival_df(time_col, event_col, event_value="1", extra_cols=None):
    """Extract clean survival DataFrame with numeric time > 0 and binary event (1/0)."""
    if _DF is None:
        raise ValueError("尚未載入資料集。")
    if time_col not in _DF.columns or event_col not in _DF.columns:
        raise ValueError("請選擇有效的存活時間與事件狀態欄位。")

    cols = [time_col, event_col] + (extra_cols or [])
    cols = list(dict.fromkeys([c for c in cols if c and c in _DF.columns]))
    sub = _DF[cols].copy()

    sub["_time"] = pd.to_numeric(sub[time_col], errors="coerce")

    def _is_event(v):
        if pd.isna(v):
            return np.nan
        s = str(v).strip()
        if s == str(event_value).strip():
            return 1.0
        # Also match float-formatted integers like "1.0" when event_value is "1"
        try:
            if float(s) == float(event_value):
                return 1.0
        except ValueError:
            pass
        return 0.0

    sub["_event"] = sub[event_col].map(_is_event)
    sub = sub.dropna(subset=["_time", "_event"])
    sub = sub[sub["_time"] >= 0].copy()

    if extra_cols:
        for c in extra_cols:
            if c in sub.columns:
                sub = sub.dropna(subset=[c])

    if len(sub) < 3:
        raise ValueError(f"有效存活觀測樣本不足（n = {len(sub)}）。")
    return sub


def _km_curve_calc(times, events):
    """Exact Kaplan-Meier estimator with Greenwood log-log 95% CI (matches R survfit)."""
    order = np.argsort(times, kind="mergesort")
    t_sorted = times[order]
    e_sorted = events[order]

    n_total = len(t_sorted)
    uniq_t = np.unique(t_sorted)

    t_pts = [0.0]
    s_pts = [1.0]
    lo_pts = [1.0]
    hi_pts = [1.0]
    censor_t = []
    censor_s = []

    surv = 1.0
    cum_var = 0.0
    z_crit = 1.959963984540054

    for t in uniq_t:
        at_risk = int(np.sum(t_sorted >= t))
        mask_t = t_sorted == t
        d_i = int(np.sum(e_sorted[mask_t] == 1))
        c_i = int(np.sum(e_sorted[mask_t] == 0))

        if d_i > 0 and at_risk > 0:
            surv *= (1.0 - d_i / at_risk)
            if at_risk > d_i:
                cum_var += d_i / (at_risk * (at_risk - d_i))

            if 0.0 < surv < 1.0 and cum_var > 0:
                se_log_log = math.sqrt(cum_var) / abs(math.log(surv))
                lo = surv ** math.exp(z_crit * se_log_log)
                hi = surv ** math.exp(-z_crit * se_log_log)
            elif surv == 0.0:
                lo, hi = 0.0, 0.0
            else:
                lo, hi = 1.0, 1.0

            t_pts.append(float(t))
            s_pts.append(float(surv))
            lo_pts.append(float(max(0.0, min(1.0, lo))))
            hi_pts.append(float(max(0.0, min(1.0, hi))))

        if c_i > 0:
            censor_t.append(float(t))
            censor_s.append(float(surv))

    t_arr = np.array(t_pts)
    s_arr = np.array(s_pts)
    lo_arr = np.array(lo_pts)
    hi_arr = np.array(hi_pts)

    # Extend survival curve horizontally to max follow-up time (standard KM convention)
    max_t = float(np.max(times))
    if max_t > t_pts[-1]:
        t_pts.append(max_t)
        s_pts.append(s_pts[-1])
        lo_pts.append(lo_pts[-1])
        hi_pts.append(hi_pts[-1])

    def _quantile_time(arr, q=0.5):
        idx = np.where(arr <= q)[0]
        return float(t_arr[idx[0]]) if len(idx) > 0 else None

    med_os = _quantile_time(s_arr, 0.5)
    med_ci_lo = _quantile_time(lo_arr, 0.5)
    med_ci_hi = _quantile_time(hi_arr, 0.5)

    def _surv_at(t_target):
        idx = np.where(t_arr <= t_target)[0]
        if len(idx) == 0:
            return 1.0
        return float(s_arr[idx[-1]])

    return {
        "n": n_total,
        "events": int(np.sum(events == 1)),
        "censored": int(np.sum(events == 0)),
        "t": t_pts,
        "surv": s_pts,
        "ci_low": lo_pts,
        "ci_high": hi_pts,
        "censor_t": censor_t,
        "censor_s": censor_s,
        "median_os": med_os,
        "median_ci_low": med_ci_lo,
        "median_ci_high": med_ci_hi,
        "max_time": float(np.max(times)),
        "surv_at": _surv_at,
    }


def _logrank_test_multi(times, events, groups, group_names):
    """Exact k-group Log-Rank test (matches R survdiff)."""
    k = len(group_names)
    event_times = np.unique(times[events == 1])
    if len(event_times) == 0 or k < 2:
        return None

    O = np.zeros(k, dtype=float)
    E = np.zeros(k, dtype=float)
    V = np.zeros((k, k), dtype=float)

    for t in event_times:
        at_risk_mask = times >= t
        n_j = float(np.sum(at_risk_mask))
        d_j = float(np.sum((times == t) & (events == 1)))
        if n_j <= 1 or d_j == 0:
            if n_j == 1 and d_j == 1:
                for g_idx, g_name in enumerate(group_names):
                    if np.any(at_risk_mask & (groups == g_name)):
                        O[g_idx] += 1.0
                        E[g_idx] += 1.0
            continue

        n_jg = np.array([float(np.sum(at_risk_mask & (groups == g))) for g in group_names])
        d_jg = np.array([float(np.sum((times == t) & (events == 1) & (groups == g))) for g in group_names])

        O += d_jg
        e_jg = n_jg * (d_j / n_j)
        E += e_jg

        factor = (d_j * (n_j - d_j)) / (n_j * n_j * (n_j - 1.0))
        for i in range(k):
            V[i, i] += factor * n_jg[i] * (n_j - n_jg[i])
            for m in range(i + 1, k):
                cov = -factor * n_jg[i] * n_jg[m]
                V[i, m] += cov
                V[m, i] += cov

    diff = O - E
    # Use first k-1 components (since sum(O-E) == 0)
    V_sub = V[:k - 1, :k - 1]
    d_sub = diff[:k - 1]
    try:
        chi2 = float(d_sub @ np.linalg.pinv(V_sub) @ d_sub)
    except np.linalg.LinAlgError:
        return None

    df_lr = k - 1
    p_val = float(stats.chi2.sf(max(0.0, chi2), df_lr))
    return {
        "chi2": max(0.0, chi2),
        "df": df_lr,
        "p_value": p_val,
        "p_formatted": _fmt_p(p_val),
        "stars": _sig_stars(p_val),
        "observed": [int(x) for x in O],
        "expected": [round(float(x), 2) for x in E],
    }


def _build_km_figure(sub, group_col, cfg):
    """Build publication-grade Kaplan-Meier Overall Survival plot with optional Risk Table."""
    style_name = cfg.get("style", "ticks")
    font_family = cfg.get("font_family", "DejaVu Sans")
    resolved_fonts = [_CJK_FONT_NAME, "DejaVu Sans"] if (font_family == "Noto Sans TC" and _CJK_FONT_NAME) else [font_family, "DejaVu Sans"]
    if _CJK_FONT_NAME and _CJK_FONT_NAME not in resolved_fonts:
        resolved_fonts.append(_CJK_FONT_NAME)

    title_size = float(cfg.get("font_title", 14))
    label_size = float(cfg.get("font_label", 12))
    tick_size = float(cfg.get("font_tick", 10))
    legend_size = float(cfg.get("font_legend", 10))

    sns.set_theme(style=style_name, rc={
        "font.family": "sans-serif" if "Sans" in resolved_fonts[0] else ("serif" if "Serif" in resolved_fonts[0] or "STIX" in resolved_fonts[0] else "monospace"),
        "font.sans-serif": resolved_fonts,
        "font.serif": resolved_fonts,
        "axes.unicode_minus": False,
        "svg.fonttype": "none",
        "axes.edgecolor": "#1E293B",
        "axes.linewidth": 1.0,
    })
    plt.rcParams["font.family"] = resolved_fonts[0]

    show_ci = bool(cfg.get("km_ci", True))
    show_censor = bool(cfg.get("km_censor", True))
    show_risk = bool(cfg.get("km_risk", True))
    palette_name = cfg.get("palette", "impressionist")

    times = sub["_time"].to_numpy(dtype=float)
    events = sub["_event"].to_numpy(dtype=float)

    if group_col and group_col in sub.columns:
        grp_series = sub[group_col].astype(str)
        group_names = sorted(grp_series.unique())
    else:
        grp_series = pd.Series(["All Patients"] * len(sub), index=sub.index)
        group_names = ["All Patients"]

    palette = _resolve_palette(palette_name, n_colors=len(group_names))
    fig_w = max(4.5, min(14.0, float(cfg.get("width", 7.5))))
    fig_h = max(3.5, min(11.0, float(cfg.get("height", 5.6))))

    if show_risk:
        h_ratio_risk = max(0.18, 0.08 * len(group_names) + 0.08)
        fig, (ax, ax_risk) = plt.subplots(
            2, 1, figsize=(fig_w, fig_h), dpi=150,
            gridspec_kw={"height_ratios": [1.0, h_ratio_risk], "hspace": 0.28},
            sharex=True,
        )
    else:
        fig, ax = plt.subplots(figsize=(fig_w, fig_h), dpi=150)
        ax_risk = None

    fig.patch.set_facecolor("white")
    ax.set_facecolor("white")

    curves = {}
    for idx, g_name in enumerate(group_names):
        mask = (grp_series == g_name).to_numpy()
        km = _km_curve_calc(times[mask], events[mask])
        curves[g_name] = km
        col = palette[idx % len(palette)]
        lbl = f"{g_name} (n={km['n']}, evt={km['events']})"

        ax.step(km["t"], km["surv"], where="post", color=col, linewidth=2.1, label=lbl, zorder=3)
        if show_ci:
            ax.fill_between(km["t"], km["ci_low"], km["ci_high"], step="post", color=col, alpha=0.14, zorder=2)
        if show_censor and len(km["censor_t"]) > 0:
            ax.scatter(km["censor_t"], km["censor_s"], marker="+", s=38, linewidths=1.3, color=col, zorder=4)

    # Log-rank annotation
    if len(group_names) >= 2:
        lr = _logrank_test_multi(times, events, grp_series.to_numpy(), group_names)
        if lr:
            p_str = "p < 0.0001" if lr["p_value"] < 0.0001 else (f"p < 0.001" if lr["p_value"] < 0.001 else f"p = {lr['p_value']:.4f}")
            ax.text(
                0.03, 0.08,
                f"Log-rank χ² = {lr['chi2']:.2f} (df = {lr['df']})\n{p_str}",
                transform=ax.transAxes, va="bottom", ha="left",
                fontsize=max(8.5, tick_size),
                bbox=dict(boxstyle="round,pad=0.38", facecolor="white", edgecolor="#CBD5E1", alpha=0.92),
                zorder=5,
            )

    # Axes range & ticks
    max_t = float(np.max(times))
    xmin = cfg.get("xmin")
    xmax = cfg.get("xmax")
    xstep = cfg.get("xstep")
    x_lo = float(xmin) if (xmin is not None and str(xmin).strip() != "") else 0.0
    x_hi = float(xmax) if (xmax is not None and str(xmax).strip() != "") else max_t * 1.04
    ax.set_xlim(x_lo, x_hi)
    ax.set_ylim(-0.02, 1.04)

    if xstep is not None and str(xstep).strip() != "" and float(xstep) > 0:
        ax.xaxis.set_major_locator(ticker.MultipleLocator(float(xstep)))

    ax.yaxis.set_major_formatter(ticker.PercentFormatter(1.0))

    time_col_name = cfg.get("time_col", "Time")
    title_str = (cfg.get("title") or "").strip() or (
        f"Overall Survival by {group_col}" if len(group_names) >= 2 else "Overall Survival (Kaplan-Meier)"
    )
    xlabel_str = (cfg.get("xlabel") or "").strip() or f"{time_col_name} (Follow-up Time)"
    ylabel_str = (cfg.get("ylabel") or "").strip() or "Overall Survival Probability"

    ax.set_title(title_str, fontsize=title_size, fontweight="bold", pad=12)
    ax.set_ylabel(ylabel_str, fontsize=label_size, fontweight="bold", labelpad=8)
    ax.tick_params(axis="both", labelsize=tick_size)
    if bool(cfg.get("ygrid", True)):
        ax.yaxis.grid(True, linestyle="--", linewidth=0.6, alpha=0.45, color="#94A3B8")
        ax.set_axisbelow(True)
    if bool(cfg.get("despine", True)):
        sns.despine(ax=ax, top=True, right=True)

    legend_pos = cfg.get("legend_pos", "upper right")
    if legend_pos != "none":
        if legend_pos == "outside":
            ax.legend(fontsize=legend_size, frameon=False, bbox_to_anchor=(1.02, 1.0), loc="upper left")
        else:
            ax.legend(fontsize=legend_size, frameon=True, framealpha=0.9, edgecolor="#E2E8F0", loc=legend_pos)

    if ax_risk is not None:
        ax_risk.set_facecolor("white")
        ax_risk.set_yticks(range(len(group_names)))
        ax_risk.set_yticklabels(group_names, fontsize=max(8.0, tick_size - 0.5), fontweight="semibold")
        ax_risk.set_ylim(-0.6, len(group_names) - 0.4)
        ax_risk.invert_yaxis()
        ax_risk.set_xlabel(xlabel_str, fontsize=label_size, fontweight="bold", labelpad=8)
        ax_risk.tick_params(axis="x", labelsize=tick_size)
        ax_risk.tick_params(axis="y", length=0, pad=12)
        for spine in ["top", "right", "left"]:
            ax_risk.spines[spine].set_visible(False)
        ax_risk.set_title("Number at Risk", loc="left", fontsize=max(8.5, tick_size), fontweight="bold", color="#334155", pad=4)

        xticks = [t for t in ax.get_xticks() if x_lo - 1e-9 <= t <= x_hi + 1e-9]
        for g_idx, g_name in enumerate(group_names):
            g_times = times[(grp_series == g_name).to_numpy()]
            col = palette[g_idx % len(palette)]
            for xt in xticks:
                n_risk = int(np.sum(g_times >= xt))
                ax_risk.text(xt, g_idx, str(n_risk), ha="center", va="center", fontsize=max(8.0, tick_size - 0.5), color=col, fontweight="semibold")
    else:
        ax.set_xlabel(xlabel_str, fontsize=label_size, fontweight="bold", labelpad=8)

    fig.tight_layout()
    return fig


def run_km_survival(time_col, event_col, event_value="1", group_col="", show_ci=True, show_censor=True, show_risk=True, palette="npg"):
    """Run Kaplan-Meier Overall Survival analysis + Log-rank test + publication plot."""
    try:
        extra = [group_col] if (group_col and group_col in _DF.columns) else []
        sub = _prepare_survival_df(time_col, event_col, event_value, extra_cols=extra)
    except Exception as exc:
        return _to_json({"error": str(exc)})

    times = sub["_time"].to_numpy(dtype=float)
    events = sub["_event"].to_numpy(dtype=float)

    if group_col and group_col in sub.columns:
        grp_series = sub[group_col].astype(str)
        group_names = sorted(grp_series.unique())
    else:
        grp_series = pd.Series(["All Patients"] * len(sub), index=sub.index)
        group_names = ["All Patients"]

    max_t = float(np.max(times))
    # Choose meaningful landmark times (e.g. 12, 24, 36, 60 if within range, else quartiles)
    if max_t >= 24:
        landmarks = [t for t in [12, 24, 36, 48, 60] if t <= max_t * 1.05][:4]
    else:
        landmarks = [round(max_t * f, 1) for f in [0.25, 0.5, 0.75]]

    group_rows = []
    for g_name in group_names:
        mask = (grp_series == g_name).to_numpy()
        km = _km_curve_calc(times[mask], events[mask])
        lm_rates = {str(t): round(km["surv_at"](t) * 100.0, 1) for t in landmarks}
        group_rows.append({
            "name": g_name,
            "n": km["n"],
            "events": km["events"],
            "censored": km["censored"],
            "median_os": km["median_os"],
            "median_ci_low": km["median_ci_low"],
            "median_ci_high": km["median_ci_high"],
            "landmarks": lm_rates,
        })

    logrank = _logrank_test_multi(times, events, grp_series.to_numpy(), group_names) if len(group_names) >= 2 else None

    # Pairwise log-rank if > 2 groups
    pairwise_lr = []
    if len(group_names) > 2:
        n_pairs = len(group_names) * (len(group_names) - 1) // 2
        for i in range(len(group_names)):
            for j in range(i + 1, len(group_names)):
                g1, g2 = group_names[i], group_names[j]
                m12 = ((grp_series == g1) | (grp_series == g2)).to_numpy()
                res12 = _logrank_test_multi(times[m12], events[m12], grp_series.to_numpy()[m12], [g1, g2])
                if res12:
                    p_adj = min(1.0, res12["p_value"] * n_pairs)
                    pairwise_lr.append({
                        "group1": g1, "group2": g2,
                        "chi2": res12["chi2"],
                        "p_raw": res12["p_value"],
                        "p_adj": p_adj,
                        "p_formatted": _fmt_p(p_adj),
                        "stars": _sig_stars(p_adj),
                    })

    # Render KM survival plot preview
    cfg = {
        "time_col": time_col, "event_col": event_col, "event_value": event_value,
        "group_col": group_col, "km_ci": show_ci, "km_censor": show_censor,
        "km_risk": show_risk, "palette": palette, "width": 7.5, "height": 5.6,
    }
    fig = _build_km_figure(sub, group_col, cfg)
    buf = io.BytesIO()
    fig.savefig(buf, format="png", dpi=150, bbox_inches="tight", facecolor="white")
    plt.close(fig)
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")

    if logrank:
        sig_word = "顯著差異" if logrank["p_value"] < 0.05 else "無顯著差異"
        apa = (
            f"Kaplan-Meier 整體存活分析（Overall Survival）顯示，{group_col} 各組間達{sig_word}："
            f"Log-rank χ²({logrank['df']}) = {logrank['chi2']:.4f}, p = {logrank['p_formatted']}（N = {len(sub)}, Events = {int(np.sum(events == 1))}）。"
        )
    else:
        r0 = group_rows[0]
        med_str = f"{r0['median_os']:.2f}" if r0["median_os"] is not None else "Not Reached"
        apa = f"Kaplan-Meier 整體存活分析（N = {r0['n']}, Events = {r0['events']}）：中位整體存活時間（Median OS）= {med_str}。"

    return _to_json({
        "test": "km_survival",
        "time_col": time_col,
        "event_col": event_col,
        "group_col": group_col or None,
        "N": len(sub),
        "total_events": int(np.sum(events == 1)),
        "landmarks": landmarks,
        "groups": group_rows,
        "logrank": logrank,
        "pairwise_logrank": pairwise_lr,
        "image_data_url": f"data:image/png;base64,{b64}",
        "apa": apa,
    })


def export_km_plot(config_json, fmt="png"):
    """Export KM Overall Survival figure as high-DPI PNG or editable SVG."""
    try:
        cfg = json.loads(config_json) if isinstance(config_json, str) else config_json
        group_col = cfg.get("group_col") or ""
        extra = [group_col] if (group_col and group_col in _DF.columns) else []
        sub = _prepare_survival_df(cfg["time_col"], cfg["event_col"], cfg.get("event_value", "1"), extra_cols=extra)
        fig = _build_km_figure(sub, group_col, cfg)
        dpi = int(cfg.get("dpi", 300))
        if fmt == "svg":
            buf = io.StringIO()
            fig.savefig(buf, format="svg", bbox_inches="tight", facecolor="white")
            plt.close(fig)
            return _to_json({"ok": True, "format": "svg", "content": buf.getvalue()})
        else:
            buf = io.BytesIO()
            fig.savefig(buf, format="png", dpi=dpi, bbox_inches="tight", facecolor="white")
            plt.close(fig)
            b64 = base64.b64encode(buf.getvalue()).decode("ascii")
            return _to_json({"ok": True, "format": "png", "content_b64": b64})
    except Exception as exc:
        plt.close("all")
        return _to_json({"ok": False, "error": str(exc)})


def _cox_ph_fit(X, times, events, ties="efron", max_iter=50, tol=1e-8):
    """
    Fit Cox Proportional Hazards model via Newton-Raphson on partial log-likelihood.
    Matches R survival::coxph(..., ties='efron' or 'breslow').
    """
    n, p = X.shape
    order = np.argsort(times, kind="mergesort")
    t_s = times[order]
    e_s = events[order]
    X_s = X[order]

    # Pre-group unique event times
    event_times = np.unique(t_s[e_s == 1])
    if len(event_times) == 0:
        raise ValueError("事件次數為 0，無法配適 Cox 迴歸模型。")

    # Standardize covariates internally for numerical stability, then unscale back
    x_mean = np.mean(X_s, axis=0)
    x_std = np.std(X_s, axis=0)
    x_std[x_std == 0] = 1.0
    Z = (X_s - x_mean) / x_std

    def _eval_ll_grad_hess(beta):
        eta = np.clip(Z @ beta, -30.0, 30.0)
        exp_eta = np.exp(eta)

        ll = 0.0
        grad = np.zeros(p, dtype=float)
        info = np.zeros((p, p), dtype=float)

        for t in event_times:
            risk_mask = t_s >= t
            evt_mask = (t_s == t) & (e_s == 1)
            d_m = int(np.sum(evt_mask))

            w_risk = exp_eta[risk_mask]
            Z_risk = Z[risk_mask]
            S0 = float(np.sum(w_risk))
            S1 = np.sum(Z_risk * w_risk[:, None], axis=0)
            S2 = Z_risk.T @ (Z_risk * w_risk[:, None])

            Z_evt = Z[evt_mask]
            sum_Z_evt = np.sum(Z_evt, axis=0)
            sum_eta_evt = float(np.sum(eta[evt_mask]))

            if ties == "breslow" or d_m == 1:
                ll += sum_eta_evt - d_m * math.log(S0)
                mean_Z = S1 / S0
                grad += sum_Z_evt - d_m * mean_Z
                info += d_m * (S2 / S0 - np.outer(mean_Z, mean_Z))
            else:
                # Efron's tie approximation
                w_evt = exp_eta[evt_mask]
                D0 = float(np.sum(w_evt))
                D1 = np.sum(Z_evt * w_evt[:, None], axis=0)
                D2 = Z_evt.T @ (Z_evt * w_evt[:, None])

                ll += sum_eta_evt
                grad += sum_Z_evt
                for j in range(d_m):
                    frac = j / d_m
                    S0_j = S0 - frac * D0
                    S1_j = S1 - frac * D1
                    S2_j = S2 - frac * D2
                    ll -= math.log(max(1e-300, S0_j))
                    mean_Z_j = S1_j / S0_j
                    grad -= mean_Z_j
                    info += (S2_j / S0_j - np.outer(mean_Z_j, mean_Z_j))

        return ll, grad, info

    beta = np.zeros(p, dtype=float)
    ll0, grad0, info0 = _eval_ll_grad_hess(beta)

    # Global Score test at beta = 0
    try:
        score_chi2 = float(grad0 @ np.linalg.pinv(info0) @ grad0)
    except np.linalg.LinAlgError:
        score_chi2 = 0.0

    ll_cur, grad_cur, info_cur = ll0, grad0, info0
    for _ in range(max_iter):
        try:
            step = np.linalg.solve(info_cur + 1e-8 * np.eye(p), grad_cur)
        except np.linalg.LinAlgError:
            step = np.linalg.pinv(info_cur) @ grad_cur

        # Backtracking line search
        alpha = 1.0
        while alpha > 1e-4:
            beta_new = beta + alpha * step
            ll_new, grad_new, info_new = _eval_ll_grad_hess(beta_new)
            if ll_new >= ll_cur - 1e-9:
                break
            alpha *= 0.5

        diff_b = np.max(np.abs(beta_new - beta))
        beta, ll_cur, grad_cur, info_cur = beta_new, ll_new, grad_new, info_new
        if diff_b < tol:
            break

    # Unscale beta and covariance matrix back to original covariate units
    cov_z = np.linalg.pinv(info_cur)
    scale_mat = np.diag(1.0 / x_std)
    beta_orig = beta / x_std
    cov_orig = scale_mat @ cov_z @ scale_mat
    se_orig = np.sqrt(np.maximum(0.0, np.diag(cov_orig)))

    lr_chi2 = max(0.0, 2.0 * (ll_cur - ll0))
    try:
        wald_chi2 = max(0.0, float(beta_orig @ np.linalg.pinv(cov_orig) @ beta_orig))
    except np.linalg.LinAlgError:
        wald_chi2 = 0.0

    # Harrell's Concordance Index (C-index)
    risk_score = X @ beta_orig
    concordant = 0.0
    permissible = 0.0
    for i in range(n):
        if events[i] != 1:
            continue
        for j in range(n):
            if times[j] > times[i]:
                permissible += 1.0
                if risk_score[i] > risk_score[j]:
                    concordant += 1.0
                elif risk_score[i] == risk_score[j]:
                    concordant += 0.5
    c_index = (concordant / permissible) if permissible > 0 else None

    return {
        "beta": beta_orig,
        "se": se_orig,
        "ll_null": ll0,
        "ll_full": ll_cur,
        "lr_chi2": lr_chi2,
        "wald_chi2": wald_chi2,
        "score_chi2": max(0.0, score_chi2),
        "c_index": c_index,
    }


def _build_forest_figure(terms, cfg):
    """Build publication-grade Forest Plot for Cox HR & 95% CI."""
    font_family = cfg.get("font_family", "DejaVu Sans")
    resolved_fonts = [_CJK_FONT_NAME, "DejaVu Sans"] if (font_family == "Noto Sans TC" and _CJK_FONT_NAME) else [font_family, "DejaVu Sans"]
    if _CJK_FONT_NAME and _CJK_FONT_NAME not in resolved_fonts:
        resolved_fonts.append(_CJK_FONT_NAME)

    plt.rcParams["font.family"] = resolved_fonts[0]
    plt.rcParams["axes.unicode_minus"] = False
    plt.rcParams["svg.fonttype"] = "none"

    k = len(terms)
    fig_w = max(7.5, min(14.0, float(cfg.get("width", 10.6))))
    fig_h = max(3.2, min(12.0, float(cfg.get("height", max(3.6, 1.4 + 0.55 * k)))))
    fig, (ax_lbl, ax_fp, ax_txt) = plt.subplots(
        1, 3, figsize=(fig_w, fig_h), dpi=150,
        gridspec_kw={"width_ratios": [2.9, 2.2, 2.1], "wspace": 0.12},
        sharey=True,
    )
    fig.patch.set_facecolor("white")
    title_str = (cfg.get("title") or "").strip()
    if title_str:
        fig.suptitle(title_str, fontsize=float(cfg.get("font_title", 13)), fontweight="bold", y=0.99)

    y_pos = np.arange(k)[::-1]
    hrs = [t["hr"] for t in terms]
    los = [t["ci95_low"] for t in terms]
    his = [t["ci95_high"] for t in terms]

    ax_fp.set_facecolor("white")
    ax_fp.axvline(1.0, color="#64748B", linestyle="--", linewidth=1.2, zorder=1)
    for y, hr, lo, hi, term in zip(y_pos, hrs, los, his, terms):
        col = "#B91C1C" if term["p_value"] < 0.05 and hr > 1 else ("#0F766E" if term["p_value"] < 0.05 and hr < 1 else "#334155")
        ax_fp.plot([lo, hi], [y, y], color=col, linewidth=2.0, zorder=2)
        ax_fp.scatter([hr], [y], color=col, s=55, marker="s", zorder=3)

    ax_fp.set_xscale("log")
    x_min = max(0.05, min(los) * 0.78)
    x_max = min(50.0, max(his) * 1.25)
    ax_fp.set_xlim(min(0.5, x_min), max(2.0, x_max))
    ax_fp.set_ylim(-0.6, k - 0.4)
    ax_fp.set_xlabel("Hazard Ratio (95% CI, Log Scale)", fontsize=10.5, fontweight="bold")
    ax_fp.tick_params(axis="x", labelsize=9.5)
    ax_fp.tick_params(axis="y", left=False, labelleft=False)
    for sp in ["top", "right", "left"]:
        ax_fp.spines[sp].set_visible(False)
    ax_fp.set_title("Hazard Ratio", fontsize=11, fontweight="bold", pad=8)

    # Left labels & right table columns
    for ax_side in (ax_lbl, ax_txt):
        ax_side.set_facecolor("white")
        ax_side.axis("off")

    ax_lbl.set_xlim(0, 1)
    ax_txt.set_xlim(0, 1)
    ax_lbl.set_title("Covariate", loc="left", fontsize=11, fontweight="bold", pad=8)
    ax_txt.set_title("HR (95% CI)            p-value", loc="left", fontsize=11, fontweight="bold", pad=8)

    for y, term in zip(y_pos, terms):
        ax_lbl.text(0.0, y, term["term"], va="center", ha="left", fontsize=9.8, fontweight="semibold", color="#0F172A")
        hr_str = f"{term['hr']:.2f} ({term['ci95_low']:.2f}–{term['ci95_high']:.2f})"
        p_col = "#B91C1C" if term["p_value"] < 0.05 else "#475569"
        ax_txt.text(0.0, y, hr_str, va="center", ha="left", fontsize=9.5, color="#0F172A", family="monospace")
        ax_txt.text(0.72, y, term["p_formatted"], va="center", ha="left", fontsize=9.5, fontweight="bold" if term["p_value"] < 0.05 else "normal", color=p_col, family="monospace")

    fig.suptitle(cfg.get("title") or "Cox Proportional Hazards Forest Plot", fontsize=13, fontweight="bold", y=0.99)
    fig.tight_layout(rect=[0, 0, 1, 0.94])
    return fig


def run_cox_regression(time_col, event_col, event_value="1", covariates_json="[]", ties="efron"):
    """Run Cox Proportional Hazards regression (univariate or multivariable)."""
    covs = json.loads(covariates_json) if isinstance(covariates_json, str) else list(covariates_json)
    covs = [c for c in covs if c in _DF.columns and c not in (time_col, event_col)]
    if not covs:
        return _to_json({"error": "請至少勾選 1 個共變項（Covariate）。"})

    try:
        sub = _prepare_survival_df(time_col, event_col, event_value, extra_cols=covs)
    except Exception as exc:
        return _to_json({"error": str(exc)})

    # Build design matrix with automatic dummy encoding for categorical covariates
    design_cols = []
    term_names = []
    ref_notes = []

    for c in covs:
        if _COL_TYPES.get(c) == "numeric":
            vals = pd.to_numeric(sub[c], errors="coerce")
            if vals.isna().any():
                sub[c] = vals
                sub = sub.dropna(subset=[c])
            if sub[c].astype(float).std(ddof=1) == 0:
                return _to_json({"error": f"數值共變項「{c}」為常數，無法納入模型。"})
            design_cols.append(sub[c].to_numpy(dtype=float))
            term_names.append(c)
        else:
            levels = sorted(sub[c].astype(str).unique())
            if len(levels) < 2:
                return _to_json({"error": f"類別共變項「{c}」僅有 1 個水準，無法納入模型。"})
            ref_lvl = levels[0]
            ref_notes.append(f"{c} (Ref: {ref_lvl})")
            for lvl in levels[1:]:
                design_cols.append((sub[c].astype(str) == lvl).to_numpy(dtype=float))
                term_names.append(f"{c}: {lvl} vs. {ref_lvl}")

    X = np.column_stack(design_cols)
    times = sub["_time"].to_numpy(dtype=float)
    events = sub["_event"].to_numpy(dtype=float)

    if len(sub) <= X.shape[1] + 2:
        return _to_json({"error": "有效樣本數相對於共變項數量過少，無法配適模型。"})

    try:
        fit = _cox_ph_fit(X, times, events, ties=ties)
    except Exception as exc:
        return _to_json({"error": f"Cox 模型配適失敗：{exc}"})

    p_dim = X.shape[1]
    terms = []
    for idx, tname in enumerate(term_names):
        b = float(fit["beta"][idx])
        se = float(fit["se"][idx])
        z = (b / se) if se > 0 else 0.0
        pv = float(2.0 * stats.norm.sf(abs(z)))
        hr = math.exp(min(20.0, max(-20.0, b)))
        ci_lo = math.exp(min(20.0, max(-20.0, b - 1.959963984540054 * se)))
        ci_hi = math.exp(min(20.0, max(-20.0, b + 1.959963984540054 * se)))
        terms.append({
            "term": tname,
            "beta": b,
            "se": se,
            "hr": hr,
            "ci95_low": ci_lo,
            "ci95_high": ci_hi,
            "z_stat": z,
            "p_value": pv,
            "p_formatted": _fmt_p(pv),
            "stars": _sig_stars(pv),
        })

    lr_p = float(stats.chi2.sf(fit["lr_chi2"], p_dim))
    wald_p = float(stats.chi2.sf(fit["wald_chi2"], p_dim))
    score_p = float(stats.chi2.sf(fit["score_chi2"], p_dim))

    fig = _build_forest_figure(terms, {"title": f"Cox PH Forest Plot ({time_col})"})
    buf = io.BytesIO()
    fig.savefig(buf, format="png", dpi=150, bbox_inches="tight", facecolor="white")
    plt.close(fig)
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")

    c_idx_str = f"{fit['c_index']:.3f}" if fit["c_index"] is not None else "NA"
    apa = (
        f"Cox 比例風險迴歸模型（N = {len(sub)}, Events = {int(np.sum(events == 1))}, ties = {ties}）整體顯著性檢定："
        f"Likelihood Ratio χ²({p_dim}) = {fit['lr_chi2']:.3f}, p = {_fmt_p(lr_p)}, "
        f"Concordance Index (C-index) = {c_idx_str}。"
    )

    return _to_json({
        "test": "cox_regression",
        "time_col": time_col,
        "event_col": event_col,
        "ties": ties,
        "N": len(sub),
        "events": int(np.sum(events == 1)),
        "df": p_dim,
        "c_index": fit["c_index"],
        "ll_null": fit["ll_null"],
        "ll_full": fit["ll_full"],
        "lr_chi2": fit["lr_chi2"],
        "lr_p": lr_p,
        "lr_p_formatted": _fmt_p(lr_p),
        "wald_chi2": fit["wald_chi2"],
        "wald_p": wald_p,
        "wald_p_formatted": _fmt_p(wald_p),
        "score_chi2": fit["score_chi2"],
        "score_p": score_p,
        "score_p_formatted": _fmt_p(score_p),
        "ref_notes": ref_notes,
        "terms": terms,
        "forest_data_url": f"data:image/png;base64,{b64}",
        "apa": apa,
    })


def export_cox_forest(config_json, fmt="png"):
    """Export Cox Forest Plot as high-DPI PNG or editable SVG."""
    try:
        cfg = json.loads(config_json) if isinstance(config_json, str) else config_json
        res = json.loads(run_cox_regression(
            cfg["time_col"], cfg["event_col"], cfg.get("event_value", "1"),
            json.dumps(cfg["covariates"]), cfg.get("ties", "efron")
        ))
        if "error" in res:
            return _to_json({"ok": False, "error": res["error"]})
        fig = _build_forest_figure(res["terms"], {"title": f"Cox PH Forest Plot ({cfg['time_col']})"})
        dpi = int(cfg.get("dpi", 300))
        if fmt == "svg":
            buf = io.StringIO()
            fig.savefig(buf, format="svg", bbox_inches="tight", facecolor="white")
            plt.close(fig)
            return _to_json({"ok": True, "format": "svg", "content": buf.getvalue()})
        else:
            buf = io.BytesIO()
            fig.savefig(buf, format="png", dpi=dpi, bbox_inches="tight", facecolor="white")
            plt.close(fig)
            b64 = base64.b64encode(buf.getvalue()).decode("ascii")
            return _to_json({"ok": True, "format": "png", "content_b64": b64})
    except Exception as exc:
        plt.close("all")
        return _to_json({"ok": False, "error": str(exc)})
