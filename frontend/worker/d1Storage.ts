import type { ExtractedArticle } from "./articleExtractor.ts";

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

export const D1_SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS articles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    url TEXT UNIQUE,
    source TEXT,
    content TEXT NOT NULL,
    author TEXT,
    published_at TEXT,
    word_count INTEGER,
    reading_time INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_articles_created_at ON articles(created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS analyses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
    language_code TEXT,
    language_name TEXT,
    language_confidence REAL,
    category TEXT,
    category_confidence REAL,
    sentiment TEXT,
    sentiment_confidence REAL,
    clickbait_score REAL,
    objectivity_score REAL,
    objectivity_details TEXT,
    summary TEXT,
    sentiment_score REAL,
    topic TEXT,
    word_count INTEGER,
    character_count INTEGER,
    reading_time INTEGER,
    model_versions TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_analyses_created_at ON analyses(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS ix_analyses_article_id ON analyses(article_id)`,
  `CREATE TABLE IF NOT EXISTS analysis_keywords (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    analysis_id INTEGER NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
    keyword TEXT NOT NULL,
    score REAL,
    rank INTEGER,
    method TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS ix_keywords_analysis_id ON analysis_keywords(analysis_id)`,
  `CREATE TABLE IF NOT EXISTS analysis_entities (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    analysis_id INTEGER NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    label TEXT NOT NULL,
    start_position INTEGER NOT NULL,
    end_position INTEGER NOT NULL,
    score REAL,
    normalized_label TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS ix_entities_analysis_id ON analysis_entities(analysis_id)`,
];

let schemaReady = false;

async function ensureSchema(db: D1Database): Promise<void> {
  if (schemaReady) return;
  await db.batch(D1_SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));
  schemaReady = true;
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function saveOrGetArticle(
  db: D1Database,
  extracted: ExtractedArticle
): Promise<{ article: StoredArticle; created: boolean }> {
  await ensureSchema(db);

  const existing = await db
    .prepare("SELECT * FROM articles WHERE url = ?1 LIMIT 1")
    .bind(extracted.url)
    .first<StoredArticle>();

  if (existing) {
    return { article: existing, created: false };
  }

  const now = new Date().toISOString();
  const inserted = await db
    .prepare(
      `INSERT INTO articles (title, url, source, content, author, published_at, word_count, reading_time, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
       ON CONFLICT(url) DO UPDATE SET updated_at = excluded.updated_at
       RETURNING *`
    )
    .bind(
      extracted.title,
      extracted.url,
      extracted.source,
      extracted.content,
      extracted.author,
      extracted.published_at,
      extracted.word_count,
      extracted.reading_time,
      now,
      now
    )
    .first<StoredArticle>();

  if (!inserted) {
    throw new Error("Gagal menyimpan artikel ke database D1.");
  }

  return { article: inserted, created: inserted.created_at === now };
}

export async function getArticleById(db: D1Database, id: number): Promise<StoredArticle | null> {
  await ensureSchema(db);
  return db.prepare("SELECT * FROM articles WHERE id = ?1 LIMIT 1").bind(id).first<StoredArticle>();
}

export async function listArticles(
  db: D1Database,
  skip = 0,
  limit = 20
): Promise<{ total: number; articles: StoredArticle[] }> {
  await ensureSchema(db);
  const countRow = await db.prepare("SELECT COUNT(*) AS cnt FROM articles").first<{ cnt: number }>();
  const rows = await db
    .prepare("SELECT * FROM articles ORDER BY created_at DESC, id DESC LIMIT ?1 OFFSET ?2")
    .bind(limit, skip)
    .all<StoredArticle>();

  return {
    total: Number(countRow?.cnt ?? 0),
    articles: rows.results ?? [],
  };
}

export async function deleteArticleById(db: D1Database, id: number): Promise<boolean> {
  await ensureSchema(db);
  await db.batch([
    db.prepare("DELETE FROM analysis_keywords WHERE analysis_id IN (SELECT id FROM analyses WHERE article_id = ?1)").bind(id),
    db.prepare("DELETE FROM analysis_entities WHERE analysis_id IN (SELECT id FROM analyses WHERE article_id = ?1)").bind(id),
    db.prepare("DELETE FROM analyses WHERE article_id = ?1").bind(id),
  ]);
  const res = await db.prepare("DELETE FROM articles WHERE id = ?1").bind(id).run();
  return Number(res.meta?.changes ?? 0) > 0;
}

export async function saveAnalysisRecord(
  db: D1Database,
  article: StoredArticle,
  fields: {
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
    word_count: number | null;
    character_count: number | null;
    reading_time: number | null;
    model_versions: Record<string, unknown> | null;
    keywords: Omit<StoredKeyword, "id">[];
    entities: Omit<StoredEntity, "id">[];
  }
): Promise<StoredAnalysis> {
  await ensureSchema(db);
  const now = new Date().toISOString();

  const row = await db
    .prepare(
      `INSERT INTO analyses (
        article_id, language_code, language_name, language_confidence,
        category, category_confidence, sentiment, sentiment_confidence,
        clickbait_score, objectivity_score, objectivity_details,
        summary, sentiment_score, topic, word_count, character_count,
        reading_time, model_versions, created_at, updated_at
      ) VALUES (
        ?1, ?2, ?3, ?4,
        ?5, ?6, ?7, ?8,
        ?9, ?10, ?11,
        NULL, NULL, NULL, ?12, ?13,
        ?14, ?15, ?16, ?17
      ) RETURNING id`
    )
    .bind(
      article.id,
      fields.language_code,
      fields.language_name,
      fields.language_confidence,
      fields.category,
      fields.category_confidence,
      fields.sentiment,
      fields.sentiment_confidence,
      fields.clickbait_score,
      fields.objectivity_score,
      JSON.stringify(fields.objectivity_details ?? {}),
      fields.word_count,
      fields.character_count,
      fields.reading_time,
      JSON.stringify(fields.model_versions ?? {}),
      now,
      now
    )
    .first<{ id: number }>();

  const analysisId = Number(row?.id ?? 0);
  if (!analysisId) {
    throw new Error("Gagal menyimpan hasil analisis ke database D1.");
  }

  const childStmts: D1PreparedStatement[] = [];
  for (const kw of fields.keywords) {
    childStmts.push(
      db
        .prepare(
          "INSERT INTO analysis_keywords (analysis_id, keyword, score, rank, method) VALUES (?1, ?2, ?3, ?4, ?5)"
        )
        .bind(analysisId, kw.keyword, kw.score, kw.rank, kw.method)
    );
  }
  for (const ent of fields.entities) {
    childStmts.push(
      db
        .prepare(
          "INSERT INTO analysis_entities (analysis_id, text, label, start_position, end_position, score, normalized_label) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"
        )
        .bind(
          analysisId,
          ent.text,
          ent.label,
          ent.start_position,
          ent.end_position,
          ent.score,
          ent.normalized_label
        )
    );
  }

  if (childStmts.length > 0) {
    await db.batch(childStmts);
  }

  const [kwRows, entRows] = await Promise.all([
    db
      .prepare("SELECT id, keyword, score, rank, method FROM analysis_keywords WHERE analysis_id = ?1 ORDER BY rank ASC, id ASC")
      .bind(analysisId)
      .all<StoredKeyword>(),
    db
      .prepare("SELECT id, text, label, start_position, end_position, score, normalized_label FROM analysis_entities WHERE analysis_id = ?1 ORDER BY id ASC")
      .bind(analysisId)
      .all<StoredEntity>(),
  ]);

  return {
    id: analysisId,
    article_id: article.id,
    language_code: fields.language_code,
    language_name: fields.language_name,
    language_confidence: fields.language_confidence,
    category: fields.category,
    category_confidence: fields.category_confidence,
    sentiment: fields.sentiment,
    sentiment_confidence: fields.sentiment_confidence,
    clickbait_score: fields.clickbait_score,
    objectivity_score: fields.objectivity_score,
    objectivity_details: fields.objectivity_details,
    summary: null,
    sentiment_score: null,
    topic: null,
    word_count: fields.word_count,
    character_count: fields.character_count,
    reading_time: fields.reading_time,
    model_versions: fields.model_versions,
    created_at: now,
    updated_at: now,
    keywords: kwRows.results ?? [],
    entities: entRows.results ?? [],
  };
}

export async function listAnalyses(
  db: D1Database,
  filters: {
    language?: string | null;
    category?: string | null;
    sentiment?: string | null;
    limit: number;
    offset: number;
  }
) {
  await ensureSchema(db);

  const clauses: string[] = [];
  const params: unknown[] = [];

  if (filters.language) {
    params.push(filters.language);
    clauses.push(`a.language_code = ?${params.length}`);
  }
  if (filters.category) {
    params.push(`${filters.category.toUpperCase()}%`);
    clauses.push(`UPPER(a.category) LIKE ?${params.length}`);
  }
  if (filters.sentiment) {
    params.push(filters.sentiment);
    clauses.push(`a.sentiment = ?${params.length}`);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

  const countRow = await db
    .prepare(`SELECT COUNT(*) AS cnt FROM analyses a ${whereSql}`)
    .bind(...params)
    .first<{ cnt: number }>();

  const listParams = [...params, filters.limit, filters.offset];
  const rows = await db
    .prepare(
      `SELECT
        a.id, a.article_id, a.created_at, a.language_code, a.language_name,
        a.category, a.sentiment, a.sentiment_confidence, a.category_confidence,
        a.language_confidence,
        art.title AS article_title, art.source AS article_source, art.published_at AS article_published_at
      FROM analyses a
      LEFT JOIN articles art ON art.id = a.article_id
      ${whereSql}
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT ?${params.length + 1} OFFSET ?${params.length + 2}`
    )
    .bind(...listParams)
    .all<Record<string, unknown>>();

  return {
    total: Number(countRow?.cnt ?? 0),
    limit: filters.limit,
    offset: filters.offset,
    items: rows.results ?? [],
  };
}

export async function getAnalysisDetail(
  db: D1Database,
  analysisId: number
): Promise<{ analysis: StoredAnalysis; article: StoredArticle } | null> {
  await ensureSchema(db);

  const rawAnalysis = await db
    .prepare("SELECT * FROM analyses WHERE id = ?1 LIMIT 1")
    .bind(analysisId)
    .first<Record<string, unknown>>();
  if (!rawAnalysis) return null;

  const article = await getArticleById(db, Number(rawAnalysis.article_id));
  if (!article) return null;

  const [kwRows, entRows] = await Promise.all([
    db
      .prepare("SELECT id, keyword, score, rank, method FROM analysis_keywords WHERE analysis_id = ?1 ORDER BY rank ASC, id ASC")
      .bind(analysisId)
      .all<StoredKeyword>(),
    db
      .prepare("SELECT id, text, label, start_position, end_position, score, normalized_label FROM analysis_entities WHERE analysis_id = ?1 ORDER BY id ASC")
      .bind(analysisId)
      .all<StoredEntity>(),
  ]);

  const analysis: StoredAnalysis = {
    id: Number(rawAnalysis.id),
    article_id: Number(rawAnalysis.article_id),
    language_code: (rawAnalysis.language_code as string) ?? null,
    language_name: (rawAnalysis.language_name as string) ?? null,
    language_confidence:
      rawAnalysis.language_confidence != null ? Number(rawAnalysis.language_confidence) : null,
    category: (rawAnalysis.category as string) ?? null,
    category_confidence:
      rawAnalysis.category_confidence != null ? Number(rawAnalysis.category_confidence) : null,
    sentiment: (rawAnalysis.sentiment as string) ?? null,
    sentiment_confidence:
      rawAnalysis.sentiment_confidence != null ? Number(rawAnalysis.sentiment_confidence) : null,
    clickbait_score: rawAnalysis.clickbait_score != null ? Number(rawAnalysis.clickbait_score) : null,
    objectivity_score:
      rawAnalysis.objectivity_score != null ? Number(rawAnalysis.objectivity_score) : null,
    objectivity_details: safeJsonParse(rawAnalysis.objectivity_details, {}),
    summary: (rawAnalysis.summary as string) ?? null,
    sentiment_score: rawAnalysis.sentiment_score != null ? Number(rawAnalysis.sentiment_score) : null,
    topic: (rawAnalysis.topic as string) ?? null,
    word_count: rawAnalysis.word_count != null ? Number(rawAnalysis.word_count) : null,
    character_count: rawAnalysis.character_count != null ? Number(rawAnalysis.character_count) : null,
    reading_time: rawAnalysis.reading_time != null ? Number(rawAnalysis.reading_time) : null,
    model_versions: safeJsonParse(rawAnalysis.model_versions, {}),
    created_at: String(rawAnalysis.created_at),
    updated_at: String(rawAnalysis.updated_at),
    keywords: kwRows.results ?? [],
    entities: entRows.results ?? [],
  };

  return { analysis, article };
}

export async function computeDashboardStats(db: D1Database) {
  await ensureSchema(db);
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  const [overviewRes, catRes, sentRes, langRes, srcRes, recentRes, trendRes] = await db.batch([
    db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM articles) AS total_articles,
        (SELECT COUNT(*) FROM analyses) AS total_analyses,
        (SELECT COUNT(*) FROM analyses WHERE language_code = 'id') AS indonesian_articles,
        (SELECT COUNT(*) FROM analyses WHERE language_code = 'en') AS english_articles,
        (SELECT COUNT(DISTINCT source) FROM articles WHERE source IS NOT NULL AND source != '') AS total_sources
    `),
    db.prepare(`
      SELECT category, COUNT(*) AS cnt
      FROM analyses
      WHERE category IS NOT NULL
      GROUP BY category
      ORDER BY cnt DESC
    `),
    db.prepare(`
      SELECT sentiment, COUNT(*) AS cnt
      FROM analyses
      WHERE sentiment IS NOT NULL
      GROUP BY sentiment
      ORDER BY cnt DESC
    `),
    db.prepare(`
      SELECT language_code, COALESCE(language_name, language_code) AS language_name, COUNT(*) AS cnt
      FROM analyses
      WHERE language_code IS NOT NULL
      GROUP BY language_code, language_name
      ORDER BY cnt DESC
    `),
    db.prepare(`
      SELECT source, COUNT(*) AS cnt
      FROM articles
      WHERE source IS NOT NULL AND source != ''
      GROUP BY source
      ORDER BY cnt DESC
      LIMIT 10
    `),
    db.prepare(`
      SELECT
        a.id, a.article_id, a.language_code, a.category, a.sentiment,
        a.sentiment_confidence, a.category_confidence, a.created_at,
        art.title AS article_title, art.source AS article_source
      FROM analyses a
      LEFT JOIN articles art ON art.id = a.article_id
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT 10
    `),
    db
      .prepare(`
        SELECT SUBSTR(created_at, 1, 10) AS day, COUNT(*) AS cnt
        FROM analyses
        WHERE created_at >= ?1
        GROUP BY day
        ORDER BY day ASC
      `)
      .bind(thirtyDaysAgo),
  ]);

  const ov = (overviewRes.results?.[0] as Record<string, number> | undefined) ?? {};
  const catRows = (catRes.results ?? []) as { category: string; cnt: number }[];
  const sentRows = (sentRes.results ?? []) as { sentiment: string; cnt: number }[];
  const langRows = (langRes.results ?? []) as { language_code: string; language_name: string; cnt: number }[];
  const srcRows = (srcRes.results ?? []) as { source: string; cnt: number }[];
  const recentRows = (recentRes.results ?? []) as Record<string, unknown>[];
  const trendRows = (trendRes.results ?? []) as { day: string; cnt: number }[];

  const catTotal = catRows.reduce((s, r) => s + Number(r.cnt), 0) || 1;
  const sentTotal = sentRows.reduce((s, r) => s + Number(r.cnt), 0) || 1;

  return {
    overview: {
      total_articles: Number(ov.total_articles ?? 0),
      total_analyses: Number(ov.total_analyses ?? 0),
      indonesian_articles: Number(ov.indonesian_articles ?? 0),
      english_articles: Number(ov.english_articles ?? 0),
      total_sources: Number(ov.total_sources ?? 0),
    },
    category_distribution: catRows.map((r) => ({
      category: r.category,
      count: Number(r.cnt),
      percentage: Number(((Number(r.cnt) / catTotal) * 100).toFixed(1)),
    })),
    sentiment_distribution: sentRows.map((r) => ({
      sentiment: r.sentiment,
      count: Number(r.cnt),
      percentage: Number(((Number(r.cnt) / sentTotal) * 100).toFixed(1)),
    })),
    language_distribution: langRows.map((r) => ({
      language_code: r.language_code,
      language_name: r.language_name,
      count: Number(r.cnt),
    })),
    top_sources: srcRows.map((r) => ({
      source: r.source,
      count: Number(r.cnt),
    })),
    recent_analyses: recentRows,
    trend: trendRows.map((r) => ({
      date: r.day,
      count: Number(r.cnt),
    })),
  };
}
