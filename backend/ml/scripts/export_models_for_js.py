"""
Export trained scikit-learn TF-IDF + linear models into a self-contained
TypeScript module (frontend/netlify/lib/modelsData.mts) using gzip+base64
so esbuild bundles them directly into Netlify Functions with zero fs/ENOENT issues.
"""

import base64
import gzip
import json
from pathlib import Path
import joblib
import numpy as np

BACKEND_DIR = Path(__file__).resolve().parents[2]
MODELS_DIR = BACKEND_DIR / "ml" / "models"
OUT_FILE = BACKEND_DIR.parent / "frontend" / "netlify" / "lib" / "modelsData.mts"
OUT_FILE.parent.mkdir(parents=True, exist_ok=True)


def _export_calibrator(cal) -> dict:
    cls_name = type(cal).__name__
    if cls_name == "IsotonicRegression":
        return {
            "type": "isotonic",
            "x": [round(float(v), 5) for v in cal.X_thresholds_],
            "y": [round(float(v), 5) for v in cal.y_thresholds_],
        }
    elif hasattr(cal, "a_") and hasattr(cal, "b_"):
        return {
            "type": "sigmoid",
            "a": round(float(cal.a_), 6),
            "b": round(float(cal.b_), 6),
        }
    raise ValueError(f"Unsupported calibrator type: {cls_name}")


def build_payload(model_filename: str, meta_filename: str, max_features: int | None = None) -> dict:
    pipe = joblib.load(MODELS_DIR / model_filename)
    meta_path = MODELS_DIR / meta_filename
    metadata = json.loads(meta_path.read_text(encoding="utf-8")) if meta_path.exists() else {}

    tfidf = pipe.steps[0][1]
    clf = pipe.steps[1][1]

    vocab = tfidf.vocabulary_
    idf = tfidf.idf_
    n_features = len(idf)
    idx_to_term = [""] * n_features
    for term, idx in vocab.items():
        idx_to_term[idx] = term

    classes = [str(c) for c in clf.classes_]
    n_classes = len(classes)
    clf_type = type(clf).__name__

    if clf_type == "LogisticRegression":
        coef = np.asarray(clf.coef_, dtype=np.float64)
        intercept = np.asarray(clf.intercept_, dtype=np.float64)
        if max_features and n_features > max_features:
            importance = np.max(np.abs(coef), axis=0)
            keep_indices = np.argsort(importance)[-max_features:]
            keep_indices.sort()
        else:
            keep_indices = np.arange(n_features)

        vocab_out = {}
        weights_out = {}
        for idx in keep_indices:
            term = idx_to_term[int(idx)]
            vocab_out[term] = round(float(idf[int(idx)]), 4)
            w = [round(float(coef[c, int(idx)]), 4) for c in range(n_classes)]
            if any(v != 0.0 for v in w):
                weights_out[term] = w

        return {
            "kind": "logistic_regression",
            "model_name": metadata.get("model_name", "Logistic Regression"),
            "classes": classes,
            "ngram_range": list(tfidf.ngram_range),
            "sublinear_tf": bool(tfidf.sublinear_tf),
            "lowercase": bool(tfidf.lowercase),
            "alpha_only": "[a-zA-Z]" in (tfidf.token_pattern or ""),
            "intercept": [round(float(v), 5) for v in intercept],
            "idf": vocab_out,
            "weights": weights_out,
        }

    elif clf_type == "CalibratedClassifierCV":
        folds = clf.calibrated_classifiers_
        n_folds = len(folds)
        avg_coef = np.zeros((n_classes, n_features), dtype=np.float64)
        avg_intercept = np.zeros(n_classes, dtype=np.float64)

        for fold in folds:
            est = fold.estimator
            avg_coef += np.asarray(est.coef_, dtype=np.float64)
            avg_intercept += np.asarray(est.intercept_, dtype=np.float64)
        avg_coef /= n_folds
        avg_intercept /= n_folds

        if max_features and n_features > max_features:
            importance = np.max(np.abs(avg_coef), axis=0)
            keep_indices = np.argsort(importance)[-max_features:]
            keep_indices.sort()
        else:
            keep_indices = np.arange(n_features)

        vocab_out = {}
        weights_out = {}
        for idx in keep_indices:
            term = idx_to_term[int(idx)]
            vocab_out[term] = round(float(idf[int(idx)]), 4)
            w = [round(float(avg_coef[c, int(idx)]), 4) for c in range(n_classes)]
            if any(v != 0.0 for v in w):
                weights_out[term] = w

        fold_calibrators = [
            [_export_calibrator(cal) for cal in fold.calibrators]
            for fold in folds
        ]

        return {
            "kind": "calibrated_linear_svm",
            "model_name": metadata.get("model_name", "Linear SVM"),
            "classes": classes,
            "ngram_range": list(tfidf.ngram_range),
            "sublinear_tf": bool(tfidf.sublinear_tf),
            "lowercase": bool(tfidf.lowercase),
            "alpha_only": "[a-zA-Z]" in (tfidf.token_pattern or ""),
            "intercept": [round(float(v), 5) for v in avg_intercept],
            "calibrators": fold_calibrators,
            "idf": vocab_out,
            "weights": weights_out,
        }

    raise ValueError(f"Unsupported classifier: {clf_type}")


def encode_gz_b64(payload: dict) -> str:
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    compressed = gzip.compress(raw, compresslevel=9)
    return base64.b64encode(compressed).decode("ascii")


if __name__ == "__main__":
    specs = [
        ("CATEGORY_ID_GZ_B64", "news_category_id_model.joblib", "news_category_id_metadata.json", 22000),
        ("CATEGORY_EN_GZ_B64", "news_category_model.joblib", "model_metadata.json", 22000),
        ("SENTIMENT_ID_GZ_B64", "sentiment_id_model.joblib", "sentiment_id_metadata.json", None),
        ("SENTIMENT_EN_GZ_B64", "sentiment_model.joblib", "sentiment_model_metadata.json", None),
    ]

    lines = [
        "// Auto-generated from backend/ml/models/*.joblib by export_models_for_js.py",
        "// Contains gzipped JSON weights for scikit-learn TF-IDF + linear classifiers.",
        "",
    ]
    total_b64 = 0
    for const_name, model_fn, meta_fn, max_feat in specs:
        payload = build_payload(model_fn, meta_fn, max_features=max_feat)
        b64 = encode_gz_b64(payload)
        total_b64 += len(b64)
        lines.append(f'export const {const_name} = "{b64}";')
        print(f"{const_name}: features={len(payload['idf'])}, b64={len(b64)/1048576:.2f} MB")

    OUT_FILE.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"Wrote {OUT_FILE} (total {total_b64/1048576:.2f} MB)")
