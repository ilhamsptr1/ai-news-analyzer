import {
  CATEGORY_EN_GZ_B64,
  CATEGORY_ID_GZ_B64,
  SENTIMENT_EN_GZ_B64,
  SENTIMENT_ID_GZ_B64,
} from "../netlify/lib/modelsData.mts";

type IsotonicCalibrator = { type: "isotonic"; x: number[]; y: number[] };
type SigmoidCalibrator = { type: "sigmoid"; a: number; b: number };
type Calibrator = IsotonicCalibrator | SigmoidCalibrator;

export type ModelKey = "category_id" | "category_en" | "sentiment_id" | "sentiment_en";

interface ExportedModel {
  kind: "logistic_regression" | "calibrated_linear_svm";
  model_name: string;
  classes: string[];
  ngram_range: [number, number];
  sublinear_tf: boolean;
  lowercase: boolean;
  alpha_only: boolean;
  intercept: number[];
  calibrators?: Calibrator[][];
  idf: Record<string, number>;
  weights: Record<string, number[]>;
}

const MODEL_B64: Record<ModelKey, string> = {
  category_id: CATEGORY_ID_GZ_B64,
  category_en: CATEGORY_EN_GZ_B64,
  sentiment_id: SENTIMENT_ID_GZ_B64,
  sentiment_en: SENTIMENT_EN_GZ_B64,
};

const modelCache = new Map<ModelKey, Promise<ExportedModel>>();

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(new ArrayBuffer(len));
  for (let i = 0; i < len; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function loadModel(key: ModelKey): Promise<ExportedModel> {
  const existing = modelCache.get(key);
  if (existing) return existing;

  const promise = (async () => {
    const compressed = base64ToBytes(MODEL_B64[key]);
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
    return (await new Response(stream).json()) as ExportedModel;
  })();

  modelCache.set(key, promise);
  return promise;
}

function stripAccents(text: string): string {
  return text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
}

function tokenize(text: string, lowercase: boolean, alphaOnly: boolean): string[] {
  let processed = stripAccents(text);
  if (lowercase) processed = processed.toLowerCase();
  const pattern = alphaOnly ? /\b[a-zA-Z]{2,}\b/g : /\b[\p{L}\p{N}_]{2,}\b/gu;
  return processed.match(pattern) ?? [];
}

function vectorizeTfidf(text: string, model: ExportedModel): Map<string, number> {
  const tokens = tokenize(text, model.lowercase, model.alpha_only);
  const [minN, maxN] = model.ngram_range;
  const counts = new Map<string, number>();

  for (let n = minN; n <= maxN; n++) {
    if (tokens.length < n) continue;
    for (let i = 0; i <= tokens.length - n; i++) {
      const term = n === 1 ? tokens[i] : tokens.slice(i, i + n).join(" ");
      if (Object.prototype.hasOwnProperty.call(model.idf, term)) {
        counts.set(term, (counts.get(term) ?? 0) + 1);
      }
    }
  }

  const vec = new Map<string, number>();
  let normSq = 0;
  for (const [term, count] of counts.entries()) {
    const tf = model.sublinear_tf ? 1 + Math.log(count) : count;
    const val = tf * model.idf[term];
    vec.set(term, val);
    normSq += val * val;
  }

  if (normSq > 0) {
    const invNorm = 1 / Math.sqrt(normSq);
    for (const [term, val] of vec.entries()) {
      vec.set(term, val * invNorm);
    }
  }

  return vec;
}

function evalIsotonic(x: number, xs: number[], ys: number[]): number {
  if (xs.length === 0) return 0.5;
  if (x <= xs[0]) return ys[0];
  const last = xs.length - 1;
  if (x >= xs[last]) return ys[last];

  let lo = 0;
  let hi = last;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  const dx = xs[hi] - xs[lo];
  if (dx === 0) return ys[hi];
  const t = (x - xs[lo]) / dx;
  return ys[lo] + t * (ys[hi] - ys[lo]);
}

function evalCalibrator(score: number, cal: Calibrator): number {
  if (cal.type === "isotonic") {
    return Math.max(0, Math.min(1, evalIsotonic(score, cal.x, cal.y)));
  }
  const expVal = Math.exp(cal.a * score + cal.b);
  return 1 / (1 + expVal);
}

function softmax(logits: number[]): number[] {
  const maxVal = Math.max(...logits);
  const exps = logits.map((v) => Math.exp(v - maxVal));
  const sum = exps.reduce((a, b) => a + b, 0) || 1;
  return exps.map((e) => e / sum);
}

export async function predictLinearModel(
  modelKey: ModelKey,
  text: string
): Promise<{ label: string; confidence: number; all_scores: Record<string, number>; model: string }> {
  const model = await loadModel(modelKey);
  const nClasses = model.classes.length;
  const vec = vectorizeTfidf(text, model);

  const rawScores = [...model.intercept];
  for (const [term, tfidfVal] of vec.entries()) {
    const w = model.weights[term];
    if (!w) continue;
    for (let c = 0; c < nClasses; c++) {
      rawScores[c] += w[c] * tfidfVal;
    }
  }

  let probs: number[];
  if (model.kind === "logistic_regression" || !model.calibrators?.length) {
    probs = softmax(rawScores);
  } else {
    probs = new Array<number>(nClasses).fill(0);
    for (const foldCals of model.calibrators) {
      const foldProbs = new Array<number>(nClasses).fill(0);
      let sum = 0;
      for (let c = 0; c < nClasses; c++) {
        const p = evalCalibrator(rawScores[c], foldCals[c]);
        foldProbs[c] = p;
        sum += p;
      }
      if (sum > 0) {
        for (let c = 0; c < nClasses; c++) {
          probs[c] += foldProbs[c] / sum;
        }
      } else {
        const sm = softmax(rawScores);
        for (let c = 0; c < nClasses; c++) {
          probs[c] += sm[c];
        }
      }
    }
    const nFolds = model.calibrators.length;
    probs = probs.map((p) => p / nFolds);
  }

  let bestIdx = 0;
  for (let i = 1; i < nClasses; i++) {
    if (probs[i] > probs[bestIdx]) bestIdx = i;
  }

  const all_scores: Record<string, number> = {};
  for (let i = 0; i < nClasses; i++) {
    all_scores[model.classes[i]] = Number(probs[i].toFixed(4));
  }

  return {
    label: model.classes[bestIdx],
    confidence: Number(probs[bestIdx].toFixed(4)),
    all_scores,
    model: model.model_name,
  };
}
