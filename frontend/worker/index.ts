import { ArticleError, extractArticleFromUrl } from "./articleExtractor.ts";
import {
  computeDashboardStats,
  deleteArticleById,
  getAnalysisDetail,
  getArticleById,
  listAnalyses,
  listArticles,
  saveAnalysisRecord,
  saveOrGetArticle,
} from "./d1Storage.ts";
import {
  detectLanguage,
  extractEntities,
  extractKeywords,
  runFullAnalysis,
} from "./nlpAnalyzer.ts";

const JSON_HEADERS: Record<string, string> = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization, Bypass-Tunnel-Reminder",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: JSON_HEADERS,
  });
}

async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const data = await req.json();
    if (data && typeof data === "object") return data as Record<string, unknown>;
    return {};
  } catch {
    throw new ArticleError("Body JSON permintaan tidak valid.", 400);
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const rawPath = url.pathname;

    if (!rawPath.startsWith("/api")) {
      return env.ASSETS.fetch(req);
    }

    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: JSON_HEADERS });
    }

    const path = rawPath.replace(/\/+$/, "") || "/api";
    const method = req.method.toUpperCase();

    console.log(JSON.stringify({ level: "info", message: "api_request", method, path }));

    try {
      // GET /api/health
      if (method === "GET" && (path === "/api/health" || path === "/api")) {
        return jsonResponse({ status: "ok", service: "AI News Analyzer API (Cloudflare Workers)" });
      }

      // POST /api/articles/extract
      if (method === "POST" && path === "/api/articles/extract") {
        const body = await readJsonBody(req);
        const extracted = await extractArticleFromUrl(String(body.url ?? ""));
        const { article, created } = await saveOrGetArticle(env.DB, extracted);
        return jsonResponse(article, created ? 201 : 200);
      }

      // POST /api/articles/analyze
      if (method === "POST" && path === "/api/articles/analyze") {
        const body = await readJsonBody(req);
        const topKeywords = Math.max(1, Math.min(20, Number(body.top_keywords ?? 10) || 10));
        const extracted = await extractArticleFromUrl(String(body.url ?? ""));
        const { article } = await saveOrGetArticle(env.DB, extracted);

        const nlp = await runFullAnalysis(article.content, article.title, null, topKeywords);
        if (!nlp.supported) {
          return jsonResponse({
            status: "unsupported_language",
            language: nlp.language,
            message:
              "Bahasa artikel tidak didukung. Saat ini AI News Analyzer mendukung Bahasa Indonesia (id) dan Bahasa Inggris (en).",
          });
        }

        const keywords = nlp.keywords.keywords.map((k, idx) => ({
          keyword: k.keyword.slice(0, 255),
          score: k.score,
          rank: idx + 1,
          method: nlp.keywords.method,
        }));

        const entities = nlp.entities.entities.map((e) => ({
          text: e.text.slice(0, 500),
          label: e.label,
          start_position: e.start,
          end_position: e.end,
          score: e.score,
          normalized_label: null,
        }));

        const savedAnalysis = await saveAnalysisRecord(env.DB, article, {
          language_code: nlp.language.code,
          language_name: nlp.language.language_name,
          language_confidence: nlp.language.confidence,
          category: nlp.category.category,
          category_confidence: nlp.category.confidence,
          sentiment: nlp.sentiment.sentiment,
          sentiment_confidence: nlp.sentiment.confidence,
          clickbait_score: nlp.clickbait.score,
          objectivity_score: nlp.objectivity.score,
          objectivity_details: nlp.objectivity.details,
          word_count: article.word_count,
          character_count: article.content.length,
          reading_time: article.reading_time,
          model_versions: {
            ner: nlp.entities.model,
            sentiment: nlp.sentiment.model,
          },
          keywords,
          entities,
        });

        return jsonResponse({ article, analysis: savedAnalysis }, 200);
      }

      // GET /api/articles
      if (method === "GET" && path === "/api/articles") {
        const skip = Math.max(0, Number(url.searchParams.get("skip") ?? 0) || 0);
        const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") ?? 20) || 20));
        return jsonResponse(await listArticles(env.DB, skip, limit));
      }

      // GET / DELETE /api/articles/:id
      const articleIdMatch = path.match(/^\/api\/articles\/(\d+)$/);
      if (articleIdMatch) {
        const id = Number(articleIdMatch[1]);
        if (method === "GET") {
          const article = await getArticleById(env.DB, id);
          if (!article) return jsonResponse({ detail: `Artikel id=${id} tidak ditemukan.` }, 404);
          return jsonResponse(article);
        }
        if (method === "DELETE") {
          const deleted = await deleteArticleById(env.DB, id);
          if (!deleted) return jsonResponse({ detail: `Artikel id=${id} tidak ditemukan.` }, 404);
          return new Response(null, { status: 204, headers: JSON_HEADERS });
        }
      }

      // GET /api/analyses
      if (method === "GET" && path === "/api/analyses") {
        const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") ?? 20) || 20));
        const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);
        return jsonResponse(
          await listAnalyses(env.DB, {
            language: url.searchParams.get("language"),
            category: url.searchParams.get("category"),
            sentiment: url.searchParams.get("sentiment"),
            limit,
            offset,
          })
        );
      }

      // GET /api/analyses/:id
      const analysisIdMatch = path.match(/^\/api\/analyses\/(\d+)$/);
      if (method === "GET" && analysisIdMatch) {
        const id = Number(analysisIdMatch[1]);
        const detail = await getAnalysisDetail(env.DB, id);
        if (!detail) return jsonResponse({ detail: `Analisis id=${id} tidak ditemukan.` }, 404);
        return jsonResponse(detail);
      }

      // GET /api/dashboard/stats
      if (method === "GET" && path === "/api/dashboard/stats") {
        return jsonResponse(await computeDashboardStats(env.DB));
      }

      // POST /api/analyze (raw text)
      if (method === "POST" && path === "/api/analyze") {
        const body = await readJsonBody(req);
        const text = String(body.text ?? "");
        const lang = body.language ? String(body.language) : null;
        const topKeywords = Math.max(1, Math.min(20, Number(body.top_keywords ?? 10) || 10));
        const nlp = await runFullAnalysis(text, null, lang, topKeywords);
        if (!nlp.supported) {
          return jsonResponse({
            status: "unsupported_language",
            language: nlp.language,
            message:
              "Bahasa artikel tidak didukung. Saat ini AI News Analyzer mendukung Bahasa Indonesia (id) dan Bahasa Inggris (en).",
          });
        }
        return jsonResponse({ status: "ok", ...nlp });
      }

      // POST /api/language/detect
      if (method === "POST" && path === "/api/language/detect") {
        const body = await readJsonBody(req);
        const lang = detectLanguage(String(body.text ?? ""));
        return jsonResponse({
          language: lang.code,
          language_name: lang.language_name,
          confidence: lang.confidence,
          method: "lexicon-detector",
          supported: lang.supported,
        });
      }

      // POST /api/keywords/extract
      if (method === "POST" && path === "/api/keywords/extract") {
        const body = await readJsonBody(req);
        const text = String(body.text ?? "");
        const topN = Math.max(1, Math.min(20, Number(body.top_n ?? 10) || 10));
        const lang = detectLanguage(text).code === "en" ? "en" : "id";
        const res = extractKeywords(text, topN, lang);
        return jsonResponse({ ...res, note: "Lower score = higher relevance." });
      }

      // POST /api/entities/extract
      if (method === "POST" && path === "/api/entities/extract") {
        const body = await readJsonBody(req);
        const text = String(body.text ?? "");
        const language = String(body.language ?? "id") === "en" ? "en" : "id";
        return jsonResponse(extractEntities(text, language));
      }

      return jsonResponse({ detail: `Endpoint ${method} ${path} tidak ditemukan.` }, 404);
    } catch (err: unknown) {
      if (err instanceof ArticleError) {
        console.error(
          JSON.stringify({
            level: "warn",
            message: "article_extraction_error",
            method,
            path,
            status: err.status,
            error: err.message,
          })
        );
        return jsonResponse({ detail: err.message }, err.status);
      }
      const msg = err instanceof Error ? err.message : "Terjadi kesalahan internal pada server.";
      console.error(
        JSON.stringify({
          level: "error",
          message: "unhandled_api_error",
          method,
          path,
          error: msg,
        })
      );
      return jsonResponse({ detail: msg }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
