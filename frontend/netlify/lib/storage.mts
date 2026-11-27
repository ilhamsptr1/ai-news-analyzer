import { createHash } from "node:crypto";
import { getStore } from "@netlify/blobs";
import type { ExtractedArticle } from "./articleExtractor.mts";

export interface StoredArticle {
  id: number;
  title: string;
  url: string | null;
  source: string | null;
  content: string;
  author: string | null;
  published_at: string | null;
  word_count: number | null;
  reading_time: number | null;
  created_at: string;
  updated_at: string;
}

export interface StoredKeyword {
  id: number;
  keyword: string;
  score: number | null;
  rank: number | null;
  method: string | null;
}

export interface StoredEntity {
  id: number;
  text: string;
  label: string;
  start_position: number;
  end_position: number;
  score: number | null;
  normalized_label: string | null;
}

export interface StoredAnalysis {
  id: number;
  article_id: number;
  language_code: string | null;
  language_name: string | null;
  language_confidence: number | null;
  category: string | null;
  category_confidence: number | null;
  sentiment: string | null;
  sentiment_confidence: number | null;
  clickbait_score: number | null;
  objectivity_score: number | null;
  objectivity_details: Record<string, unknown> | null;
  summary: string | null;
  sentiment_score: number | null;
  topic: string | null;
  word_count: number | null;
  character_count: number | null;
  reading_time: number | null;
  model_versions: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
  keywords: StoredKeyword[];
  entities: StoredEntity[];
}

interface StoredAnalysisBundle {
  analysis: StoredAnalysis;
  article: StoredArticle;
}

interface BlobStoreLike {
  get(key: string, opts?: { type: "json" }): Promise<unknown | null>;
  setJSON(key: string, data: unknown): Promise<unknown>;
  list(opts?: { prefix?: string }): Promise<{ blobs: { key: string }[] }>;
  delete(key: string): Promise<void>;
}

const memoryFallback = new Map<string, unknown>();

function getDataStore(): BlobStoreLike {
  try {
    return getStore({ name: "ai-news-analyzer-data", consistency: "strong" }) as unknown as BlobStoreLike;
  } catch {
    return {
      async get(key: string) {
        return memoryFallback.has(key) ? memoryFallback.get(key) : null;
      },
      async setJSON(key: string, data: unknown) {
        memoryFallback.set(key, data);
      },
      async list(opts?: { prefix?: string }) {
        const prefix = opts?.prefix ?? "";
        const blobs = Array.from(memoryFallback.keys())
          .filter((k) => k.startsWith(prefix))
          .map((key) => ({ key }));
        return { blobs };
      },
      async delete(key: string) {
        memoryFallback.delete(key);
      },
    };
  }
}

function generateId(): number {
  return Date.now() * 100 + Math.floor(Math.random() * 100);
}

function hashUrl(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 32);
}

export async function saveOrGetArticle(extracted: ExtractedArticle): Promise<{ article: StoredArticle; created: boolean }> {
  const store = getDataStore();
  const urlKey = `url/${hashUrl(extracted.url)}`;

  try {
    const mapped = (await store.get(urlKey, { type: "json" })) as { article_id?: number } | null;
    if (mapped?.article_id) {
      const existing = (await store.get(`article/${mapped.article_id}`, { type: "json" })) as StoredArticle | null;
      if (existing) return { article: existing, created: false };
    }
  } catch {
    // Proceed to create fresh record
  }

  const now = new Date().toISOString();
  const article: StoredArticle = {
    id: generateId(),
    title: extracted.title,
    url: extracted.url,
    source: extracted.source,
    content: extracted.content,
    author: extracted.author,
    published_at: extracted.published_at,
    word_count: extracted.word_count,
    reading_time: extracted.reading_time,
    created_at: now,
    updated_at: now,
  };

  try {
    await Promise.all([
      store.setJSON(`article/${article.id}`, article),
      store.setJSON(urlKey, { article_id: article.id }),
    ]);
  } catch (err) {
    console.warn("Netlify Blobs write warning (article):", err);
  }

  return { article, created: true };
}

export async function getArticleById(id: number): Promise<StoredArticle | null> {
  const store = getDataStore();
  return (await store.get(`article/${id}`, { type: "json" })) as StoredArticle | null;
}

export async function listArticles(skip = 0, limit = 20): Promise<{ total: number; articles: StoredArticle[] }> {
  const store = getDataStore();
  const { blobs } = await store.list({ prefix: "article/" });
  const items = (
    await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" }) as Promise<StoredArticle | null>))
  ).filter((a): a is StoredArticle => Boolean(a));

  items.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id);
  return {
    total: items.length,
    articles: items.slice(skip, skip + limit),
  };
}

export async function deleteArticleById(id: number): Promise<boolean> {
  const store = getDataStore();
  const existing = await getArticleById(id);
  if (!existing) return false;
  await store.delete(`article/${id}`);
  if (existing.url) {
    await store.delete(`url/${hashUrl(existing.url)}`);
  }
  return true;
}

export async function saveAnalysisBundle(
  article: StoredArticle,
  analysisFields: Omit<StoredAnalysis, "id" | "article_id" | "created_at" | "updated_at">
): Promise<StoredAnalysis> {
  const store = getDataStore();
  const now = new Date().toISOString();
  const analysis: StoredAnalysis = {
    ...analysisFields,
    id: generateId(),
    article_id: article.id,
    created_at: now,
    updated_at: now,
  };

  const bundle: StoredAnalysisBundle = { analysis, article };
  try {
    await store.setJSON(`analysis/${analysis.id}`, bundle);
  } catch (err) {
    console.warn("Netlify Blobs write warning (analysis):", err);
  }

  return analysis;
}

async function loadAllAnalysisBundles(): Promise<StoredAnalysisBundle[]> {
  const store = getDataStore();
  const { blobs } = await store.list({ prefix: "analysis/" });
  if (!blobs.length) return [];

  // Read most recent 250 entries sorted by key descending
  const sortedKeys = blobs.map((b) => b.key).sort().reverse().slice(0, 250);
  const results = await Promise.all(
    sortedKeys.map((k) => store.get(k, { type: "json" }) as Promise<StoredAnalysisBundle | null>)
  );

  return results
    .filter((b): b is StoredAnalysisBundle => Boolean(b?.analysis))
    .sort((a, b) => b.analysis.created_at.localeCompare(a.analysis.created_at) || b.analysis.id - a.analysis.id);
}

export async function listAnalyses(filters: {
  language?: string | null;
  category?: string | null;
  sentiment?: string | null;
  limit: number;
  offset: number;
}) {
  let bundles = await loadAllAnalysisBundles();

  if (filters.language) {
    bundles = bundles.filter((b) => b.analysis.language_code === filters.language);
  }
  if (filters.category) {
    bundles = bundles.filter((b) =>
      (b.analysis.category || "").toUpperCase().startsWith(filters.category!.toUpperCase())
    );
  }
  if (filters.sentiment) {
    bundles = bundles.filter((b) => b.analysis.sentiment === filters.sentiment);
  }

  const total = bundles.length;
  const pageItems = bundles.slice(filters.offset, filters.offset + filters.limit).map(({ analysis, article }) => ({
    id: analysis.id,
    article_id: analysis.article_id,
    created_at: analysis.created_at,
    language_code: analysis.language_code,
    language_name: analysis.language_name,
    category: analysis.category,
    sentiment: analysis.sentiment,
    sentiment_confidence: analysis.sentiment_confidence,
    category_confidence: analysis.category_confidence,
    language_confidence: analysis.language_confidence,
    article_title: article?.title ?? null,
    article_source: article?.source ?? null,
    article_published_at: article?.published_at ?? null,
  }));

  return {
    total,
    limit: filters.limit,
    offset: filters.offset,
    items: pageItems,
  };
}

export async function getAnalysisDetail(id: number): Promise<StoredAnalysisBundle | null> {
  const store = getDataStore();
  return (await store.get(`analysis/${id}`, { type: "json" })) as StoredAnalysisBundle | null;
}

export async function computeDashboardStats() {
  const [bundles, articleList] = await Promise.all([loadAllAnalysisBundles(), listArticles(0, 500)]);

  const totalArticles = Math.max(articleList.total, new Set(bundles.map((b) => b.article?.id)).size);
  const totalAnalyses = bundles.length;
  const indonesianArticles = bundles.filter((b) => b.analysis.language_code === "id").length;
  const englishArticles = bundles.filter((b) => b.analysis.language_code === "en").length;

  const sourceCounts = new Map<string, number>();
  for (const a of articleList.articles) {
    if (a.source) sourceCounts.set(a.source, (sourceCounts.get(a.source) ?? 0) + 1);
  }
  if (sourceCounts.size === 0) {
    for (const b of bundles) {
      const src = b.article?.source;
      if (src) sourceCounts.set(src, (sourceCounts.get(src) ?? 0) + 1);
    }
  }

  const catCounts = new Map<string, number>();
  const sentCounts = new Map<string, number>();
  const langCounts = new Map<string, { name: string; count: number }>();
  const trendCounts = new Map<string, number>();

  const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;

  for (const { analysis } of bundles) {
    if (analysis.category) {
      catCounts.set(analysis.category, (catCounts.get(analysis.category) ?? 0) + 1);
    }
    if (analysis.sentiment) {
      sentCounts.set(analysis.sentiment, (sentCounts.get(analysis.sentiment) ?? 0) + 1);
    }
    if (analysis.language_code) {
      const prev = langCounts.get(analysis.language_code);
      langCounts.set(analysis.language_code, {
        name: analysis.language_name || analysis.language_code,
        count: (prev?.count ?? 0) + 1,
      });
    }
    const ts = new Date(analysis.created_at).getTime();
    if (!Number.isNaN(ts) && ts >= thirtyDaysAgo) {
      const day = analysis.created_at.slice(0, 10);
      trendCounts.set(day, (trendCounts.get(day) ?? 0) + 1);
    }
  }

  const catTotal = Array.from(catCounts.values()).reduce((a, b) => a + b, 0) || 1;
  const sentTotal = Array.from(sentCounts.values()).reduce((a, b) => a + b, 0) || 1;

  return {
    overview: {
      total_articles: totalArticles,
      total_analyses: totalAnalyses,
      indonesian_articles: indonesianArticles,
      english_articles: englishArticles,
      total_sources: sourceCounts.size,
    },
    category_distribution: Array.from(catCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([category, count]) => ({
        category,
        count,
        percentage: Number(((count / catTotal) * 100).toFixed(1)),
      })),
    sentiment_distribution: Array.from(sentCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([sentiment, count]) => ({
        sentiment,
        count,
        percentage: Number(((count / sentTotal) * 100).toFixed(1)),
      })),
    language_distribution: Array.from(langCounts.entries())
      .sort((a, b) => b[1].count - a[1].count)
      .map(([language_code, v]) => ({
        language_code,
        language_name: v.name,
        count: v.count,
      })),
    top_sources: Array.from(sourceCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([source, count]) => ({ source, count })),
    recent_analyses: bundles.slice(0, 10).map(({ analysis, article }) => ({
      id: analysis.id,
      article_id: analysis.article_id,
      article_title: article?.title ?? null,
      article_source: article?.source ?? null,
      language_code: analysis.language_code,
      category: analysis.category,
      sentiment: analysis.sentiment,
      sentiment_confidence: analysis.sentiment_confidence,
      category_confidence: analysis.category_confidence,
      created_at: analysis.created_at,
    })),
    trend: Array.from(trendCounts.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([date, count]) => ({ date, count })),
  };
}
