/**
 * Streaming HTML Article Extractor for Cloudflare Workers.
 *
 * Uses Cloudflare's native C++ streaming HTMLRewriter with a bounded 2 MiB
 * byte stream so large pages never buffer unbounded strings in memory and
 * JS CPU usage stays under 1 ms per extraction.
 */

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

const MAX_HTML_BYTES = 2 * 1024 * 1024; // 2 MiB stream cap

const BLOCKED_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "::1",
  "[::1]",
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

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "-",
  mdash: "-",
  lsquo: "'",
  rsquo: "'",
  ldquo: '"',
  rdquo: '"',
  hellip: "...",
  copy: "©",
};

function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity[0] === "#") {
      const code =
        entity[1] === "x" || entity[1] === "X"
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
      if (!Number.isNaN(code) && code > 0 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }
      return full;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? full;
  });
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
    lower.startsWith("follow ") ||
    lower.startsWith("tonton juga") ||
    lower.startsWith("cek berita dan artikel") ||
    lower.startsWith("dapatkan update berita")
  ) {
    return true;
  }
  return false;
}

function cleanText(raw: string): string {
  return decodeHtmlEntities(raw)
    .normalize("NFC")
    .replace(/\u0000/g, "")
    .replace(/\[(?:sunting(?: sumber)?|\d+|[a-z])\]/gi, "")
    .replace(/\r\n|\r/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => {
      if (!line) return false;
      const lower = line.toLowerCase();
      if (
        lower.startsWith("baca juga") ||
        lower.startsWith("lihat juga") ||
        lower.startsWith("simak juga") ||
        lower.startsWith("scroll to continue") ||
        lower === "advertisement"
      ) {
        return false;
      }
      return true;
    })
    .join("\n\n")
    .trim();
}

function cleanTitle(raw: string): string {
  return decodeHtmlEntities(raw).normalize("NFC").replace(/\s+/g, " ").trim();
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

function capResponseStream(res: Response, maxBytes: number): Response {
  if (!res.body) return res;
  let bytesRead = 0;
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (bytesRead >= maxBytes) return;
      const remaining = maxBytes - bytesRead;
      if (chunk.byteLength <= remaining) {
        bytesRead += chunk.byteLength;
        controller.enqueue(chunk);
      } else {
        bytesRead += remaining;
        controller.enqueue(chunk.subarray(0, remaining));
      }
    },
  });
  return new Response(res.body.pipeThrough(limiter), {
    status: res.status,
    headers: res.headers,
  });
}

async function fetchUpstreamResponse(url: string): Promise<{ response: Response; finalUrl: string }> {
  const userAgents = [DESKTOP_UA, MOBILE_UA];
  let lastError: ArticleError | null = null;

  for (let i = 0; i < userAgents.length; i++) {
    try {
      const res = await fetch(url, {
        method: "GET",
        redirect: "follow",
        signal: AbortSignal.timeout(20000),
        headers: {
          "User-Agent": userAgents[i],
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
          "Cache-Control": "no-cache",
        },
      });

      if (!res.ok) {
        await res.body?.cancel();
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

      return { response: capResponseStream(res, MAX_HTML_BYTES), finalUrl: res.url || url };
    } catch (err: unknown) {
      if (err instanceof ArticleError) {
        if (i === 0) {
          lastError = err;
          continue;
        }
        throw err;
      }
      const isTimeout =
        err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      lastError = new ArticleError(
        isTimeout
          ? "Situs berita sumber terlalu lama merespons (timeout). Silakan coba lagi."
          : "Tidak dapat menghubungi situs berita sumber. Periksa tautan lalu coba lagi.",
        isTimeout ? 504 : 502
      );
      if (i === 0) continue;
      throw lastError;
    }
  }

  throw lastError ?? new ArticleError("Gagal mengambil halaman berita.", 502);
}

function parseJsonLdCandidates(blocks: string[]): Record<string, unknown> {
  const candidates: Record<string, unknown>[] = [];
  for (const raw of blocks) {
    if (!raw.trim()) continue;
    try {
      const parsed = JSON.parse(decodeHtmlEntities(raw));
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.["@graph"])
          ? parsed["@graph"]
          : [parsed];
      for (const item of list) {
        if (item && typeof item === "object") {
          const typeVal = String((item as Record<string, unknown>)["@type"] ?? "");
          if (/NewsArticle|Article|ReportageNewsArticle|WebPage/i.test(typeVal)) {
            candidates.push(item as Record<string, unknown>);
          }
        }
      }
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }

  return (
    candidates.find((c) => typeof c.articleBody === "string" && (c.articleBody as string).length > 120) ??
    candidates.find((c) => /NewsArticle|Article/i.test(String(c["@type"] ?? ""))) ??
    candidates[0] ??
    {}
  );
}

function resolveAuthor(metaAuthor: string, jsonLd: Record<string, unknown>): string | null {
  if (metaAuthor.trim()) return cleanTitle(metaAuthor).slice(0, 500);
  const rawAuthor = jsonLd.author;
  if (typeof rawAuthor === "string" && rawAuthor.trim()) return cleanTitle(rawAuthor).slice(0, 500);
  if (Array.isArray(rawAuthor) && rawAuthor.length > 0) {
    const names = rawAuthor
      .map((a) => (typeof a === "string" ? a : (a as Record<string, unknown>)?.name))
      .filter((n): n is string => typeof n === "string" && Boolean(n.trim()));
    if (names.length) return cleanTitle(names.join("; ")).slice(0, 500);
  }
  if (
    rawAuthor &&
    typeof rawAuthor === "object" &&
    typeof (rawAuthor as Record<string, unknown>).name === "string"
  ) {
    const name = cleanTitle((rawAuthor as Record<string, unknown>).name as string);
    return name ? name.slice(0, 500) : null;
  }
  return null;
}

const PRIORITY_P_SELECTOR = [
  ".detail__body-text p",
  ".read__content p",
  ".itp_bodycontent p",
  ".detail-text p",
  ".content_detail p",
  ".article-content p",
  ".article-body p",
  ".post-content p",
  ".entry-content p",
  ".body-text p",
  ".article__content p",
  ".news-content p",
  ".detail-content p",
  "#detikdetail p",
  "#article-body p",
].join(", ");

const ARTICLE_P_SELECTOR = "article p, main p, #content p, #main-content p, .content p";

const EXCLUDED_P_SELECTOR = [
  "nav p",
  "footer p",
  "header p",
  "aside p",
  "form p",
  ".related p",
  ".baca-juga p",
  ".bacajuga p",
  ".sidebar p",
  ".comment p",
  ".comments p",
  ".footer p",
  ".widget p",
].join(", ");

interface ParagraphBucket {
  items: string[];
  buf: string;
  linkChars: number;
  excluded: boolean;
  insideScriptOrStyle: boolean;
}

function flushBucket(bucket: ParagraphBucket) {
  const cleaned = decodeHtmlEntities(bucket.buf).replace(/\s+/g, " ").trim();
  if (
    cleaned &&
    !bucket.excluded &&
    !isNoiseParagraph(cleaned) &&
    !(bucket.linkChars > cleaned.length * 0.75 && cleaned.length < 160)
  ) {
    bucket.items.push(cleaned);
  }
  bucket.buf = "";
  bucket.linkChars = 0;
  bucket.excluded = false;
}

async function extractWithHtmlRewriter(res: Response, finalUrl: string): Promise<ExtractedArticle> {
  let ogTitle = "";
  let metaDesc = "";
  let metaAuthor = "";
  let metaDate = "";
  let docTitle = "";
  let firstH1 = "";
  let h1Captured = false;
  let activeH1 = false;

  const jsonLdBlocks: string[] = [];
  let currentJsonLd = "";

  const priorityBucket: ParagraphBucket = {
    items: [],
    buf: "",
    linkChars: 0,
    excluded: false,
    insideScriptOrStyle: false,
  };
  const articleBucket: ParagraphBucket = {
    items: [],
    buf: "",
    linkChars: 0,
    excluded: false,
    insideScriptOrStyle: false,
  };
  const bodyBucket: ParagraphBucket = {
    items: [],
    buf: "",
    linkChars: 0,
    excluded: false,
    insideScriptOrStyle: false,
  };

  let suppressedDepth = 0;

  const attachBucketHandlers = (rewriter: HTMLRewriter, selector: string, bucket: ParagraphBucket) => {
    rewriter
      .on(selector, {
        element(el) {
          flushBucket(bucket);
          el.onEndTag(() => {
            flushBucket(bucket);
          });
        },
        text(chunk) {
          if (suppressedDepth === 0 && bucket.buf.length < 8000) {
            bucket.buf += chunk.text;
          }
        },
      })
      .on(`${selector} a`, {
        text(chunk) {
          if (suppressedDepth === 0) {
            bucket.linkChars += chunk.text.length;
          }
        },
      });
  };

  const rewriter = new HTMLRewriter()
    .on("script, style, noscript, svg", {
      element(el) {
        const typeAttr = (el.getAttribute("type") || "").toLowerCase();
        const isJsonLd = el.tagName === "script" && typeAttr.includes("ld+json");
        if (isJsonLd) {
          currentJsonLd = "";
          el.onEndTag(() => {
            if (currentJsonLd.trim()) jsonLdBlocks.push(currentJsonLd);
            currentJsonLd = "";
          });
        } else {
          suppressedDepth++;
          el.onEndTag(() => {
            suppressedDepth = Math.max(0, suppressedDepth - 1);
          });
        }
      },
      text(chunk) {
        if (currentJsonLd.length < 131072) {
          currentJsonLd += chunk.text;
        }
      },
    })
    .on("meta", {
      element(el) {
        const prop = (el.getAttribute("property") || "").toLowerCase();
        const name = (el.getAttribute("name") || "").toLowerCase();
        const itemprop = (el.getAttribute("itemprop") || "").toLowerCase();
        const content = el.getAttribute("content") || "";
        if (!content) return;

        if (!ogTitle && (prop === "og:title" || name === "twitter:title")) ogTitle = content;
        if (!metaDesc && (prop === "og:description" || name === "description")) metaDesc = content;
        if (!metaAuthor && (name === "author" || prop === "article:author")) metaAuthor = content;
        if (
          !metaDate &&
          (prop === "article:published_time" ||
            name === "publishdate" ||
            name === "publish-date" ||
            name === "date" ||
            itemprop === "datepublished")
        ) {
          metaDate = content;
        }
      },
    })
    .on("title", {
      text(chunk) {
        if (docTitle.length < 600) docTitle += chunk.text;
      },
    })
    .on("h1", {
      element(el) {
        if (!h1Captured) {
          activeH1 = true;
          el.onEndTag(() => {
            activeH1 = false;
            if (firstH1.trim()) h1Captured = true;
          });
        }
      },
      text(chunk) {
        if (activeH1 && firstH1.length < 600) firstH1 += chunk.text;
      },
    });

  attachBucketHandlers(rewriter, PRIORITY_P_SELECTOR, priorityBucket);
  attachBucketHandlers(rewriter, ARTICLE_P_SELECTOR, articleBucket);
  attachBucketHandlers(rewriter, "p", bodyBucket);

  rewriter.on(EXCLUDED_P_SELECTOR, {
    element() {
      articleBucket.excluded = true;
      bodyBucket.excluded = true;
    },
  });

  // Stream through HTMLRewriter and discard transformed output chunks without buffering
  const transformed = rewriter.transform(res);
  if (transformed.body) {
    const reader = transformed.body.getReader();
    while (true) {
      const { done } = await reader.read();
      if (done) break;
    }
  }

  flushBucket(priorityBucket);
  flushBucket(articleBucket);
  flushBucket(bodyBucket);

  const jsonLd = parseJsonLdCandidates(jsonLdBlocks);
  const rawTitle =
    ogTitle ||
    (typeof jsonLd.headline === "string" ? jsonLd.headline : "") ||
    firstH1 ||
    docTitle ||
    "";
  const title = cleanTitle(rawTitle);
  if (!title) {
    throw new ArticleError("Judul artikel tidak ditemukan pada halaman tersebut.", 422);
  }

  const author = resolveAuthor(metaAuthor, jsonLd);
  const publishedAt = parseIsoDate(metaDate) || parseIsoDate(jsonLd.datePublished) || null;

  let rawContent = "";
  if (typeof jsonLd.articleBody === "string" && jsonLd.articleBody.trim().length >= 160) {
    rawContent = jsonLd.articleBody;
  }

  const priorityJoined = priorityBucket.items.join("\n\n");
  const articleJoined = articleBucket.items.join("\n\n");
  const bodyJoined = bodyBucket.items.join("\n\n");

  if (priorityJoined.length > rawContent.length && priorityJoined.length >= 150) {
    rawContent = priorityJoined;
  } else if (!rawContent && articleJoined.length >= 150) {
    rawContent = articleJoined;
  } else if (!rawContent && bodyJoined.length >= 100) {
    rawContent = bodyJoined;
  }

  let content = cleanText(rawContent);
  if (content.length < 100 && metaDesc) {
    content = cleanText(`${title}. ${metaDesc} ${content}`);
  }

  const contentLower = content.toLowerCase();
  if (
    content.length < 80 ||
    NOISE_PHRASES.some((p) => contentLower.includes(p) && content.length < 400)
  ) {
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
    url: finalUrl.slice(0, 2048),
    source: extractSource(finalUrl).slice(0, 255),
    author,
    published_at: publishedAt,
    word_count: wordCount,
    reading_time: readingTime,
  };
}

export async function extractArticleFromUrl(rawUrl: string): Promise<ExtractedArticle> {
  const safeUrl = validateAndNormalizeUrl(rawUrl);
  const { response, finalUrl } = await fetchUpstreamResponse(safeUrl);
  return extractWithHtmlRewriter(response, finalUrl);
}
