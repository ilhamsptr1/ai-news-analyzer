import * as cheerio from "cheerio";

export interface ExtractedArticle {
  title: string;
  content: string;
  url: string;
  source: string;
  author: string | null;
  published_at: string | null;
  word_count: number;
  reading_time: number;
}

export class ArticleError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

const BLOCKED_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "::1",
  "metadata",
  "metadata.google.internal",
  "169.254.169.254",
]);

const PRIVATE_IP_RE = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.|0\.|fc|fd|fe80:)/i;

const NOISE_PHRASES = [
  "enable javascript",
  "please enable cookies",
  "you need to enable javascript",
  "access denied",
  "just a moment...",
];

const CONTENT_SELECTORS = [
  ".detail__body-text",
  ".read__content",
  ".itp_bodycontent",
  ".detail-text",
  ".content_detail",
  ".article-content",
  ".article-body",
  ".post-content",
  ".entry-content",
  ".body-text",
  ".article__content",
  ".news-content",
  ".detail-content",
  "#detikdetail",
  "#article-body",
  "article",
  "main",
  "#content",
  "#main-content",
  ".content",
];

const AD_CLASS_RE =
  /(?:^|[\s_-])(cookie|banner|advertisement|ads?|promo|popup|modal|comment|comments|sidebar|widget|related|baca-?juga|share|social|newsletter|subscribe|footer|navbar|breadcrumb|pagination)(?:$|[\s_-])/i;

function isNoiseParagraph(text: string): boolean {
  const lower = text.toLowerCase().trim();
  if (lower.length < 25) return true;
  if (
    lower.startsWith("baca juga") ||
    lower.startsWith("lihat juga") ||
    lower.startsWith("simak juga") ||
    lower.startsWith("scroll to continue") ||
    lower.startsWith("advertisement") ||
    lower.startsWith("subscribe") ||
    lower.startsWith("follow ")
  ) {
    return true;
  }
  return false;
}

function extractParagraphsFrom($: cheerio.CheerioAPI, root: cheerio.Cheerio<any>): string {
  const paras: string[] = [];
  root.find("p").each((_, el) => {
    const p = $(el);
    // Skip paragraphs that are mostly links (related articles / nav lists)
    const fullText = p.text().replace(/\s+/g, " ").trim();
    if (isNoiseParagraph(fullText)) return;
    const linkTextLen = p
      .find("a")
      .toArray()
      .reduce((sum, a) => sum + $(a).text().trim().length, 0);
    if (linkTextLen > fullText.length * 0.75 && fullText.length < 160) return;
    paras.push(fullText);
  });
  return paras.join("\n\n");
}

export function validateAndNormalizeUrl(rawInput: string): string {
  if (!rawInput || typeof rawInput !== "string") {
    throw new ArticleError("URL tidak boleh kosong.", 400);
  }

  let candidate = rawInput.trim();
  const embedded = candidate.match(/https?:\/\/[^\s<>'"`]+/i);
  if (embedded) {
    candidate = embedded[0].replace(/[.,);]+$/, "");
  } else if (!candidate.includes("://") && candidate.split("/")[0].includes(".")) {
    candidate = `https://${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new ArticleError("Format URL tidak valid. Pastikan URL diawali https://", 400);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ArticleError("Hanya protokol http dan https yang didukung.", 400);
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || BLOCKED_HOSTS.has(host) || PRIVATE_IP_RE.test(host) || host.endsWith(".local")) {
    throw new ArticleError("Akses ke alamat internal atau lokal tidak diizinkan.", 400);
  }

  return parsed.toString();
}

function cleanText(raw: string): string {
  return raw
    .normalize("NFC")
    .replace(/\u0000/g, "")
    .replace(/\[(?:sunting(?: sumber)?|\d+|[a-z])\]/gi, "")
    .replace(/\r\n|\r/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => {
      if (!line) return false;
      const lower = line.toLowerCase();
      if (lower.startsWith("baca juga:") || lower.startsWith("scroll to continue") || lower === "advertisement") {
        return false;
      }
      return true;
    })
    .join("\n\n")
    .trim();
}

function cleanTitle(raw: string): string {
  return raw.normalize("NFC").replace(/\s+/g, " ").trim();
}

function parseIsoDate(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const d = new Date(raw.trim());
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function extractSource(url: string): string {
  try {
    const h = new URL(url).hostname;
    return h.startsWith("www.") ? h.slice(4) : h;
  } catch {
    return "";
  }
}

async function fetchHtml(url: string): Promise<{ html: string; finalUrl: string }> {
  const userAgents = [DESKTOP_UA, MOBILE_UA];
  let lastError: ArticleError | null = null;

  for (let i = 0; i < userAgents.length; i++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await fetch(url, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
        headers: {
          "User-Agent": userAgents[i],
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
          "Cache-Control": "no-cache",
        },
      });
      clearTimeout(timer);

      if (!res.ok) {
        if ((res.status === 403 || res.status === 429 || res.status >= 500) && i === 0) {
          lastError = new ArticleError(`Situs sumber merespons HTTP ${res.status}.`, 502);
          continue;
        }
        if (res.status === 403) {
          throw new ArticleError("Situs berita sumber memblokir pengambilan otomatis (HTTP 403).", 502);
        }
        if (res.status === 404) {
          throw new ArticleError("Halaman artikel berita tidak ditemukan (HTTP 404).", 404);
        }
        throw new ArticleError(`Situs berita sumber gagal diakses (HTTP ${res.status}).`, 502);
      }

      const html = await res.text();
      if (html && html.trim().length > 100) {
        return { html, finalUrl: res.url || url };
      }
      lastError = new ArticleError("Halaman berita mengembalikan konten kosong.", 422);
    } catch (err: unknown) {
      clearTimeout(timer);
      if (err instanceof ArticleError) {
        if (i === 0) {
          lastError = err;
          continue;
        }
        throw err;
      }
      const isAbort = err instanceof Error && err.name === "AbortError";
      lastError = new ArticleError(
        isAbort
          ? "Situs berita sumber terlalu lama merespons (timeout). Silakan coba lagi."
          : "Tidak dapat menghubungi situs berita sumber. Periksa tautan lalu coba lagi.",
        isAbort ? 504 : 502
      );
      if (i === 0) continue;
      throw lastError;
    }
  }

  throw lastError ?? new ArticleError("Gagal mengambil halaman berita.", 502);
}

function extractJsonLd($: cheerio.CheerioAPI): Record<string, unknown> {
  const candidates: Record<string, unknown>[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).text();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.["@graph"])
          ? parsed["@graph"]
          : [parsed];
      for (const item of list) {
        if (item && typeof item === "object") {
          const typeVal = String(item["@type"] ?? "");
          if (/NewsArticle|Article|ReportageNewsArticle|WebPage/i.test(typeVal)) {
            candidates.push(item as Record<string, unknown>);
          }
        }
      }
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  });
  return (
    candidates.find((c) => typeof c.articleBody === "string" && (c.articleBody as string).length > 120) ??
    candidates.find((c) => /NewsArticle|Article/i.test(String(c["@type"] ?? ""))) ??
    candidates[0] ??
    {}
  );
}

function extractAuthor(jsonLd: Record<string, unknown>, $: cheerio.CheerioAPI): string | null {
  const metaAuthor = $('meta[name="author"]').attr("content")?.trim();
  if (metaAuthor) return metaAuthor.slice(0, 500);

  const rawAuthor = jsonLd.author;
  if (typeof rawAuthor === "string" && rawAuthor.trim()) return rawAuthor.trim().slice(0, 500);
  if (Array.isArray(rawAuthor) && rawAuthor.length > 0) {
    const names = rawAuthor
      .map((a) => (typeof a === "string" ? a : (a as Record<string, unknown>)?.name))
      .filter((n): n is string => typeof n === "string" && Boolean(n.trim()));
    if (names.length) return names.join("; ").slice(0, 500);
  }
  if (rawAuthor && typeof rawAuthor === "object" && typeof (rawAuthor as Record<string, unknown>).name === "string") {
    return ((rawAuthor as Record<string, unknown>).name as string).trim().slice(0, 500) || null;
  }
  return null;
}

export async function extractArticleFromUrl(rawUrl: string): Promise<ExtractedArticle> {
  const safeUrl = validateAndNormalizeUrl(rawUrl);
  const { html, finalUrl } = await fetchHtml(safeUrl);

  const $ = cheerio.load(html);
  const jsonLd = extractJsonLd($);

  const rawTitle =
    $('meta[property="og:title"]').attr("content") ||
    (typeof jsonLd.headline === "string" ? jsonLd.headline : "") ||
    $("title").text() ||
    $("h1").first().text() ||
    "";
  const title = cleanTitle(rawTitle);
  if (!title) {
    throw new ArticleError("Judul artikel tidak ditemukan pada halaman tersebut.", 422);
  }

  const author = extractAuthor(jsonLd, $);
  const publishedAt =
    parseIsoDate($('meta[property="article:published_time"]').attr("content")) ||
    parseIsoDate($('meta[name="publishdate"]').attr("content")) ||
    parseIsoDate($('meta[name="publish-date"]').attr("content")) ||
    parseIsoDate($('meta[itemprop="datePublished"]').attr("content")) ||
    parseIsoDate(jsonLd.datePublished) ||
    null;

  const metaDescription =
    $('meta[property="og:description"]').attr("content")?.trim() ||
    $('meta[name="description"]').attr("content")?.trim() ||
    "";

  // Remove strictly non-content tags first
  $("script, style, nav, footer, header, aside, form, iframe, noscript, button, svg, figure figcaption").remove();

  // Carefully remove noise blocks WITHOUT deleting wrappers that hold real article paragraphs
  $("[class], [id]").each((_, el) => {
    const node = $(el);
    const cls = `${node.attr("class") || ""} ${node.attr("id") || ""}`;
    if (!cls.trim() || !AD_CLASS_RE.test(cls)) return;
    if (/detail__body|read__content|article[-_]?(content|body)|post[-_]?content|body[-_]?text|itp_body/i.test(cls)) {
      return;
    }
    const substantialParas = node
      .find("p")
      .toArray()
      .filter((p) => !isNoiseParagraph($(p).text())).length;
    if (substantialParas >= 3) return;
    node.remove();
  });

  let rawContent = "";
  if (typeof jsonLd.articleBody === "string" && jsonLd.articleBody.trim().length >= 160) {
    rawContent = jsonLd.articleBody;
  }

  // Try known news selectors and pick the one with the richest paragraph content
  if (!rawContent) {
    let bestText = "";
    for (const selector of CONTENT_SELECTORS) {
      $(selector).each((_, el) => {
        const candidate = extractParagraphsFrom($, $(el));
        if (candidate.length > bestText.length) {
          bestText = candidate;
        }
      });
    }
    if (bestText.length >= 150) {
      rawContent = bestText;
    }
  }

  // Readability-style paragraph density fallback across all containers
  if (!rawContent || rawContent.trim().length < 150) {
    let bestContainerText = "";
    let bestScore = 0;
    $("article, main, section, div").each((_, el) => {
      const node = $(el);
      // Direct <p> children score highest (avoids selecting <body> wrapper)
      const directParas = node
        .children("p")
        .toArray()
        .map((p) => $(p).text().replace(/\s+/g, " ").trim())
        .filter((t) => !isNoiseParagraph(t));
      if (directParas.length < 2) return;
      const joined = directParas.join("\n\n");
      const score = joined.length + directParas.length * 40;
      if (score > bestScore) {
        bestScore = score;
        bestContainerText = joined;
      }
    });
    if (bestContainerText.length > rawContent.length) {
      rawContent = bestContainerText;
    }
  }

  // Final body <p> sweep
  if (!rawContent || rawContent.trim().length < 100) {
    const bodyText = extractParagraphsFrom($, $("body"));
    if (bodyText.length > rawContent.length) {
      rawContent = bodyText;
    }
  }

  let content = cleanText(rawContent);
  if (content.length < 100 && metaDescription) {
    content = cleanText(`${title}. ${metaDescription} ${content}`);
  }

  const contentLower = content.toLowerCase();
  if (content.length < 80 || NOISE_PHRASES.some((p) => contentLower.includes(p) && content.length < 400)) {
    throw new ArticleError(
      "Konten artikel tidak dapat diekstrak. Halaman mungkin memerlukan login/paywall, hanya berisi video, atau menggunakan JavaScript penuh.",
      422
    );
  }

  const wordCount = content.split(/\s+/).filter(Boolean).length;
  const readingTime = Math.max(1, Math.round(wordCount / 230));

  return {
    title: title.slice(0, 500),
    content,
    url: (finalUrl || safeUrl).slice(0, 2048),
    source: extractSource(finalUrl || safeUrl).slice(0, 255),
    author,
    published_at: publishedAt,
    word_count: wordCount,
    reading_time: readingTime,
  };
}
