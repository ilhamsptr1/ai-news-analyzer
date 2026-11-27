import { predictLinearModel } from "./mlClassifier.mts";

// ---------------------------------------------------------------------------
// 1. Language Detection (Indonesian vs English vs Other)
// ---------------------------------------------------------------------------

const ID_WORDS = new Set([
  "yang", "dan", "di", "ke", "dari", "untuk", "dengan", "pada", "ini", "itu",
  "tidak", "akan", "telah", "oleh", "dalam", "juga", "adalah", "atau", "sebagai",
  "bahwa", "tersebut", "karena", "saat", "namun", "menurut", "kata", "jakarta",
  "indonesia", "pemerintah", "tahun", "orang", "bisa", "dapat", "harus", "lebih",
  "sudah", "belum", "masih", "sangat", "hanya", "antara", "setelah", "sebelum",
  "terhadap", "melalui", "berdasarkan", "mengatakan", "menyatakan", "terkait",
  "sehingga", "ketika", "jika", "kami", "kita", "mereka", "saya", "dia",
]);

const EN_WORDS = new Set([
  "the", "and", "of", "to", "in", "is", "for", "that", "on", "with", "as", "by",
  "at", "from", "this", "it", "be", "are", "was", "were", "has", "have", "had",
  "will", "would", "could", "should", "not", "but", "or", "an", "which", "who",
  "they", "their", "them", "been", "also", "said", "about", "more", "after",
  "before", "between", "into", "over", "under", "during", "while", "because",
  "however", "according", "government", "company", "market", "people", "years",
]);

export function detectLanguage(text: string, override?: string | null) {
  if (override === "id" || override === "en") {
    return {
      code: override,
      language_name: override === "id" ? "Indonesian" : "English",
      source: "provided",
      confidence: null as number | null,
      supported: true,
    };
  }

  const tokens = (text.toLowerCase().match(/\b[a-z]{2,}\b/g) ?? []).slice(0, 600);
  let idHits = 0;
  let enHits = 0;
  for (const t of tokens) {
    if (ID_WORDS.has(t)) idHits++;
    if (EN_WORDS.has(t)) enHits++;
  }

  const totalTokens = Math.max(tokens.length, 1);
  const idRatio = idHits / totalTokens;
  const enRatio = enHits / totalTokens;

  // Detect non-Latin scripts
  const nonLatinCount = (text.match(/[\u0400-\u04FF\u0600-\u06FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/g) ?? []).length;
  if (nonLatinCount > text.length * 0.25) {
    return {
      code: "unknown",
      language_name: "Unsupported",
      source: "auto",
      confidence: 0.9,
      supported: false,
    };
  }

  if (idHits === 0 && enHits === 0) {
    return {
      code: "unknown",
      language_name: "Unknown",
      source: "auto",
      confidence: 0.5,
      supported: false,
    };
  }

  if (idRatio < 0.03 && enRatio < 0.03) {
    return {
      code: "other",
      language_name: "Other",
      source: "auto",
      confidence: 0.75,
      supported: false,
    };
  }

  const sumHits = idHits + enHits;
  if (idHits >= enHits) {
    return {
      code: "id",
      language_name: "Indonesian",
      source: "auto",
      confidence: Number(Math.min(0.9999, Math.max(0.6, idHits / sumHits)).toFixed(4)),
      supported: true,
    };
  }

  return {
    code: "en",
    language_name: "English",
    source: "auto",
    confidence: Number(Math.min(0.9999, Math.max(0.6, enHits / sumHits)).toFixed(4)),
    supported: true,
  };
}

// ---------------------------------------------------------------------------
// 2. Keyword Extraction (Statistical N-Gram Scorer, YAKE-compatible order)
// ---------------------------------------------------------------------------

const STOP_ID = new Set([
  "dan", "yang", "pada", "dari", "untuk", "dengan", "adalah", "atau", "di", "ke",
  "dalam", "ini", "itu", "sebuah", "suatu", "sebagai", "oleh", "kepada", "saat",
  "bahwa", "serta", "karena", "bagi", "seperti", "telah", "akan", "dapat", "bisa",
  "harus", "ada", "tersebut", "tentang", "setelah", "jika", "lagi", "namun",
  "ketika", "juga", "tidak", "bukan", "hanya", "sudah", "belum", "masih", "sangat",
  "lebih", "antara", "sebelum", "hingga", "sampai", "secara", "menurut", "kata",
  "ujar", "ujarnya", "dia", "kami", "kita", "mereka", "saya", "anda", "para",
  "sehingga", "agar", "meski", "tetapi", "tapi", "namun", "yakni", "yaitu",
  "terkait", "atas", "bawah", "depan", "belakang", "selain", "sementara", "adapun",
  "dalam", "pun", "kali", "baru", "lama", "lain", "lainnya", "banyak", "sedikit",
]);

const STOP_EN = new Set([
  "the", "a", "an", "and", "or", "but", "in", "on", "at", "to", "for", "of", "with",
  "by", "from", "as", "into", "this", "that", "is", "are", "was", "were", "it",
  "its", "he", "she", "they", "we", "who", "which", "said", "such", "more", "all",
  "any", "one", "also", "just", "so", "be", "been", "has", "have", "had", "not",
  "will", "would", "can", "could", "should", "may", "might", "their", "them",
  "there", "here", "about", "after", "before", "over", "under", "between", "through",
  "during", "while", "when", "where", "how", "why", "what", "than", "then", "now",
  "very", "some", "most", "other", "into", "out", "up", "down", "new", "first",
]);

export function extractKeywords(text: string, topN = 10, language = "id") {
  const stop = language === "id" ? STOP_ID : STOP_EN;
  const sentences = text.split(/[.!?\n]+/).filter((s) => s.trim().length > 5);
  const tokenFreq = new Map<string, number>();
  const phraseStats = new Map<string, { display: string; freq: number; firstPos: number; len: number; upperBonus: number }>();

  let wordIdx = 0;
  for (const sentence of sentences) {
    const rawWords = sentence.match(/[A-Za-zÀ-ÿ0-9]+(?:-[A-Za-zÀ-ÿ0-9]+)*/g) ?? [];
    const lowerWords = rawWords.map((w) => w.toLowerCase());
    for (const lw of lowerWords) {
      if (lw.length >= 3 && !stop.has(lw) && !/^\d+$/.test(lw)) {
        tokenFreq.set(lw, (tokenFreq.get(lw) ?? 0) + 1);
      }
    }

    for (let i = 0; i < rawWords.length; i++) {
      for (let n = 1; n <= 3; n++) {
        if (i + n > rawWords.length) continue;
        const sliceRaw = rawWords.slice(i, i + n);
        const sliceLow = lowerWords.slice(i, i + n);

        if (stop.has(sliceLow[0]) || stop.has(sliceLow[sliceLow.length - 1])) continue;
        if (sliceLow.every((w) => stop.has(w) || /^\d+$/.test(w))) continue;
        const display = sliceRaw.join(" ");
        if (display.length < 3 || /^\d+([.,]\d+)*$/.test(display)) continue;

        const key = sliceLow.join(" ");
        const upperCount = sliceRaw.filter((w) => /^[A-Z]/.test(w)).length;
        const existing = phraseStats.get(key);
        if (existing) {
          existing.freq += 1;
          existing.upperBonus = Math.max(existing.upperBonus, upperCount / n);
        } else {
          phraseStats.set(key, {
            display,
            freq: 1,
            firstPos: wordIdx + i,
            len: n,
            upperBonus: upperCount / n,
          });
        }
      }
    }
    wordIdx += rawWords.length;
  }

  const scored: { keyword: string; score: number }[] = [];
  for (const [key, st] of phraseStats.entries()) {
    const parts = key.split(" ");
    const avgTf = parts.reduce((sum, w) => sum + (tokenFreq.get(w) ?? 1), 0) / parts.length;
    const posWeight = 1 + Math.log1p(st.firstPos / 20);
    const lenBoost = st.len === 2 ? 0.65 : st.len === 3 ? 0.75 : 1.0;
    const capBoost = 1 - st.upperBonus * 0.25;
    // Lower score = higher relevance (YAKE convention)
    const score = (posWeight * lenBoost * capBoost) / (1 + st.freq * 1.6 + Math.log1p(avgTf));
    scored.push({ keyword: st.display, score: Number(score.toFixed(6)) });
  }

  scored.sort((a, b) => a.score - b.score);

  const unique: { keyword: string; score: number }[] = [];
  const seen = new Set<string>();
  for (const item of scored) {
    const low = item.keyword.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    unique.push(item);
    if (unique.length >= Math.max(1, Math.min(20, topN))) break;
  }

  return {
    keywords: unique,
    method: "yake-lite",
    total: unique.length,
  };
}

// ---------------------------------------------------------------------------
// 3. Lightweight Multilingual NER (PERSON / ORGANIZATION / LOCATION)
// ---------------------------------------------------------------------------

const STOP_CAP = new Set([
  "namun", "menurut", "terkait", "sementara", "selain", "meski", "meskipun",
  "dalam", "pada", "untuk", "sebagai", "karena", "sedangkan", "sebelumnya",
  "adapun", "hingga", "saat", "ketika", "berdasarkan", "melalui", "dengan",
  "para", "dia", "kami", "kita", "mereka", "saya", "anda", "beliau", "ini",
  "itu", "tersebut", "akan", "telah", "sudah", "belum", "tidak", "bukan",
  "hanya", "juga", "bahkan", "yakni", "yaitu", "adalah", "bahwa", "agar",
  "jika", "apabila", "kalau", "seperti", "antara", "sekitar", "setelah",
  "sebelum", "selama", "sejak", "atas", "bawah", "harapan", "harapannya",
  "breaking", "news", "baca", "simak", "lihat", "saksikan", "foto", "video",
  "warga", "masyarakat", "publik", "rakyat", "orang", "pihak", "kasus",
  "perkara", "hukum", "proses", "sidang", "keputusan", "langkah",
  "senin", "selasa", "rabu", "kamis", "jumat", "sabtu", "minggu",
  "januari", "februari", "maret", "april", "mei", "juni", "juli",
  "agustus", "september", "oktober", "november", "desember",
  "the", "this", "that", "these", "those", "however", "according", "meanwhile",
  "after", "before", "during", "while", "when", "where", "what", "which", "who",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "january", "february", "march", "june", "july", "august", "october", "december",
  "they", "their", "there", "here", "some", "many", "most", "more", "other",
]);

const PERSON_PREFIXES = new Set([
  "presiden", "wapres", "menteri", "menkominfo", "menkeu", "menlu", "menhan",
  "mendagri", "menkes", "mendikbud", "menkumham", "menko", "kapolri", "wakapolri",
  "panglima", "jenderal", "komjen", "irjen", "brigjen", "kombes", "akbp", "akp",
  "ketum", "ketua", "wakil", "direktur", "dirut", "komisaris", "gubernur",
  "bupati", "walikota", "hakim", "jaksa", "pengacara", "tersangka", "terdakwa",
  "saksi", "korban", "pelatih", "pemain", "prof", "dr", "drs", "ir", "kh",
  "president", "minister", "general", "governor", "mayor", "senator", "judge",
  "ceo", "cfo", "cto", "founder", "director", "chairman", "mr", "ms", "mrs",
  "eks", "mantan", "former",
]);

const ORG_KEYWORDS = new Set([
  "pt", "cv", "tbk", "bumn", "bumd", "polri", "bareskrim", "polda", "polres",
  "polsek", "tni", "kpk", "dpr", "mpr", "dpd", "mk", "ma", "ky", "ptun", "pn",
  "kejagung", "kejaksaan", "kementerian", "kemenkeu", "kemendagri", "kemlu",
  "kemenkes", "kemendikbud", "kemenkominfo", "komdigi", "bpk", "ojk", "bi",
  "bps", "bmkg", "bnpb", "basarnas", "kpu", "bawaslu", "projo", "pdip",
  "gerindra", "golkar", "nasdem", "pkb", "pks", "pan", "demokrat", "ppp", "psi",
  "pertamina", "pln", "telkom", "bri", "bca", "bni", "mandiri", "garuda",
  "gojek", "goto", "tokopedia", "shopee", "grab", "traveloka", "google", "apple",
  "microsoft", "meta", "openai", "tesla", "amazon", "nvidia", "samsung", "fifa",
  "pssi", "afc", "uefa", "nba", "pbb", "un", "who", "imf", "asean", "nato", "eu",
  "fbi", "cia", "nasa", "sec", "universitas", "institut", "partai", "yayasan",
  "lembaga", "badan", "komisi", "dewan", "pengadilan", "mahkamah", "bank",
  "inc", "corp", "corporation", "ltd", "llc", "group", "university", "institute",
  "ministry", "department", "agency", "police", "court", "parliament", "congress",
  "inews", "detik", "kompas", "tempo", "cnn", "cnbc", "reuters", "bloomberg", "bbc",
  "komunikasi", "informatika", "keuangan", "pendidikan", "kesehatan", "pertahanan",
  "perdagangan", "perindustrian", "pertanian", "perhubungan", "sosial", "agama",
]);

const LOC_KEYWORDS = new Set([
  "jakarta", "bandung", "surabaya", "medan", "semarang", "makassar", "yogyakarta",
  "jogja", "solo", "surakarta", "bali", "denpasar", "balikpapan", "samarinda",
  "banjarmasin", "pontianak", "manado", "palembang", "lampung", "padang",
  "pekanbaru", "batam", "tangerang", "bekasi", "depok", "bogor", "malang",
  "aceh", "papua", "maluku", "kalimantan", "sumatera", "sumatra", "sulawesi",
  "jawa", "banten", "ntb", "ntt", "lombok", "ikn", "nusantara", "indonesia",
  "singapura", "singapore", "malaysia", "thailand", "vietnam", "filipina",
  "philippines", "australia", "amerika", "usa", "china", "tiongkok", "jepang",
  "japan", "korea", "india", "inggris", "britain", "prancis", "france", "jerman",
  "germany", "belanda", "rusia", "russia", "ukraina", "ukraine", "palestina",
  "palestine", "israel", "gaza", "iran", "turki", "mesir", "arab", "saudi",
  "qatar", "dubai", "uae", "kanada", "canada", "london", "paris", "berlin",
  "tokyo", "beijing", "shanghai", "seoul", "moskow", "washington", "california",
  "sydney", "jelambar", "senayan", "menteng", "sudirman", "thamrin",
]);

const LOC_PREFIXES = new Set([
  "kota", "kabupaten", "provinsi", "kecamatan", "kelurahan", "desa", "jalan",
  "jl", "masjid", "gereja", "bandara", "pelabuhan", "stasiun", "gunung",
  "sungai", "danau", "pulau", "pantai", "kawasan", "wilayah", "daerah", "dki",
  "city", "county", "state", "mount", "river", "lake", "island", "street", "airport",
]);

const GENERIC_NOUNS = new Set([
  "ruang", "pelaksana", "presiden", "gubernur", "menteri", "direktur", "kantor",
  "pusat", "area", "kawasan", "wilayah", "daerah", "kota", "kabupaten", "provinsi",
  "negara", "jalan", "gedung", "lantai", "pejabat", "koordinator", "kepala",
  "wakil", "ketua", "umum", "mantan", "jenderal", "kapolri", "hakim", "jaksa",
  "retail", "street", "central", "center", "office", "building", "district", "region",
]);

const CONNECTORS = new Set(["of", "the", "and", "for", "van", "von", "bin", "binti", "al", "el", "de", "da", "di"]);

const CANDIDATE_RE =
  /\b(?:[A-Z][a-zA-Z0-9'-]+)(?:\s+(?:(?:[A-Z][a-zA-Z0-9'-]+)|(?:dan|of|the|van|bin|binti|al|de)\s+[A-Z][a-zA-Z0-9'-]+)){0,4}\b/g;

export function extractEntities(text: string, language = "id") {
  const safeText = text.slice(0, 15000);
  const found: { text: string; label: string; start: number; end: number; score: number }[] = [];

  for (const match of safeText.matchAll(CANDIDATE_RE)) {
    const rawPhrase = match[0].replace(/^[ .,:;"'()[\]{}]+|[ .,:;"'()[\]{}]+$/g, "");
    let startIdx = match.index ?? 0;
    const endIdx = startIdx + match[0].length;
    if (rawPhrase.length < 2) continue;

    const words = rawPhrase.split(/\s+/);
    while (words.length && STOP_CAP.has(words[0].toLowerCase().replace(/\.$/, ""))) {
      const removed = words.shift()!;
      startIdx += removed.length + 1;
    }
    if (!words.length) continue;

    let hadPersonPrefix = false;
    while (words.length && PERSON_PREFIXES.has(words[0].toLowerCase().replace(/\.$/, ""))) {
      hadPersonPrefix = true;
      const removed = words.shift()!;
      startIdx += removed.length + 1;
    }
    if (!words.length) continue;

    const phrase = words.join(" ").replace(/^[ .,:;"'()[\]{}]+|[ .,:;"'()[\]{}]+$/g, "");
    if (phrase.length < 2) continue;

    const phraseLower = phrase.toLowerCase();
    const tokensLower = words.map((w) => w.toLowerCase().replace(/\.$/, ""));
    if (STOP_CAP.has(phraseLower) || GENERIC_NOUNS.has(phraseLower)) continue;
    if ((phrase.match(/[a-zA-Z]/g) ?? []).length < 2) continue;
    if (/^\d+([.,]\d+)*$/.test(phrase)) continue;

    const leftCtx = safeText.slice(Math.max(0, startIdx - 40), startIdx).toLowerCase();
    const leftTokens = leftCtx.match(/[a-z]+/g) ?? [];
    const prevWord = leftTokens[leftTokens.length - 1] ?? "";
    const prevTwo = leftTokens.slice(-2);

    let label: string | null = null;
    let score = 0.8;

    if (
      ORG_KEYWORDS.has(phraseLower) ||
      tokensLower.some((t) => ORG_KEYWORDS.has(t)) ||
      (words.length === 1 && phrase === phrase.toUpperCase() && phrase.length >= 2 && phrase.length <= 7 && !LOC_KEYWORDS.has(phraseLower))
    ) {
      label = "ORGANIZATION";
      score = tokensLower.some((t) => ORG_KEYWORDS.has(t)) ? 0.88 : 0.78;
    } else if (
      LOC_KEYWORDS.has(phraseLower) ||
      LOC_PREFIXES.has(tokensLower[0]) ||
      tokensLower.some((t) => LOC_KEYWORDS.has(t)) ||
      (["di", "ke", "dari", "in", "at", "from"].includes(prevWord) && words.length <= 3 && !hadPersonPrefix)
    ) {
      if (hadPersonPrefix && !tokensLower.some((t) => LOC_KEYWORDS.has(t))) {
        label = "PERSON";
        score = 0.86;
      } else if (LOC_KEYWORDS.has(phraseLower) || LOC_PREFIXES.has(tokensLower[0]) || tokensLower.some((t) => LOC_KEYWORDS.has(t))) {
        label = "LOCATION";
        score = 0.87;
      } else if (words.length >= 2) {
        label = "LOCATION";
        score = 0.75;
      }
    } else if (
      hadPersonPrefix ||
      prevTwo.some((w) => PERSON_PREFIXES.has(w)) ||
      ["kata", "ujar", "ucap", "ungkap", "tegas", "jelas", "tambah", "sebut", "menurut", "oleh", "said"].includes(prevWord) ||
      (words.length >= 2 && words.length <= 4 && words.every((w) => /^[A-Z]/.test(w) || CONNECTORS.has(w.toLowerCase())))
    ) {
      label = "PERSON";
      score = hadPersonPrefix || prevTwo.some((w) => PERSON_PREFIXES.has(w)) ? 0.89 : 0.81;
    }

    if (!label) continue;

    found.push({
      text: phrase.slice(0, 500),
      label,
      start: Math.max(0, startIdx),
      end: Math.max(0, endIdx),
      score: Number(score.toFixed(4)),
    });
  }

  const dedup = new Map<string, (typeof found)[number]>();
  for (const ent of found) {
    const key = `${ent.text.toLowerCase()}::${ent.label}`;
    const existing = dedup.get(key);
    if (!existing || ent.score > existing.score) {
      dedup.set(key, ent);
    }
  }

  const entities = Array.from(dedup.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, 30);

  return {
    language,
    model: "lightweight-multilingual-ner-v1",
    entities,
  };
}

// ---------------------------------------------------------------------------
// 4. Clickbait & Objectivity Detectors (Exact parity with Python backend)
// ---------------------------------------------------------------------------

const CLICKBAIT_ID = [
  /\bmengejutkan\b/i, /\bviral\b/i, /\bgeger\b/i, /\bbikin heboh\b/i,
  /\balasan kenapa\b/i, /\binilah\b/i, /\bterungkap\b/i, /\bbongkar\b/i,
  /\bfakta mengejutkan\b/i, /\bkamu tidak akan percaya\b/i, /\bjangan sampai\b/i,
];

const CLICKBAIT_EN = [
  /\bshocking\b/i, /\bviral\b/i, /\bmind-blowing\b/i, /\byou won't believe\b/i,
  /\bthis is why\b/i, /\breason why\b/i, /\bsecret to\b/i, /\bwhat happens next\b/i,
  /\bunbelievable\b/i, /\bgone wrong\b/i,
];

export function detectClickbait(title: string | null | undefined, text: string, lang: string) {
  if (!title) return { score: 0.0, reasons: ["No title provided"] };

  let score = 0.0;
  const reasons: string[] = [];

  if (/[!]{2,}|[?]{2,}|\?!/.test(title)) {
    score += 0.3;
    reasons.push("Punctuation abuse (e.g., !!! or ???)");
  } else if (title.includes("?")) {
    score += 0.1;
    reasons.push("Question in title");
  }

  const words = title.split(/\s+/);
  const capsWords = words.filter((w) => w.length > 3 && w === w.toUpperCase() && /[A-Z]/.test(w));
  if (capsWords.length > 1) {
    score += 0.2;
    reasons.push("Multiple all-caps words");
  } else if (title === title.toUpperCase() && /[A-Z]/.test(title)) {
    score += 0.5;
    reasons.push("Title is completely capitalized");
  }

  const triggers = lang === "id" ? CLICKBAIT_ID : CLICKBAIT_EN;
  const hits = triggers.filter((re) => re.test(title)).length;
  if (hits > 0) {
    score += Math.min(0.4, hits * 0.2);
    reasons.push(`Contains ${hits} clickbait trigger word(s)`);
  }

  if (title.length > 100 && text.length < 500) {
    score += 0.2;
    reasons.push("Long title but very short content");
  }

  return { score: Number(Math.min(1, Math.max(0, score)).toFixed(2)), reasons };
}

const OPINION_ID = [
  /\bmenurut saya\b/gi, /\bmenurut kami\b/gi, /\bopini\b/gi, /\bpendapat\b/gi,
  /\bseharusnya\b/gi, /\bsemestinya\b/gi, /\bsebaiknya\b/gi, /\bmungkin\b/gi,
  /\bdiduga\b/gi, /\bsepertinya\b/gi, /\btampaknya\b/gi, /\bdiyakini\b/gi,
  /\bsangat buruk\b/gi, /\bmengerikan\b/gi, /\bluar biasa\b/gi, /\bmemalukan\b/gi,
  /\bhebat\b/gi, /\bterbaik\b/gi, /\bterburuk\b/gi, /\bgila\b/gi, /\bbodoh\b/gi,
];

const FACTUAL_ID = [
  /\bberdasarkan data\b/gi, /\bmenurut laporan\b/gi, /\bmengatakan bahwa\b/gi,
  /\bmenyatakan\b/gi, /\bmelaporkan\b/gi, /\bdikutip dari\b/gi, /\bdilansir\b/gi,
  /\btahun 20\d\d\b/gi, /\b\d+%/gi, /\brp\s?\d+\b/gi, /\bsekitar \d+\b/gi,
  /\btanggal \d+\b/gi,
];

const OPINION_EN = [
  /\bin my opinion\b/gi, /\bi think\b/gi, /\bi believe\b/gi, /\bwe think\b/gi,
  /\bshould\b/gi, /\bprobably\b/gi, /\ballegedly\b/gi, /\bseems like\b/gi,
  /\bappears to\b/gi, /\bterrible\b/gi, /\bawful\b/gi, /\bamazing\b/gi,
  /\bshameful\b/gi, /\bgreatest\b/gi, /\bworst\b/gi, /\bcrazy\b/gi, /\bstupid\b/gi,
];

const FACTUAL_EN = [
  /\baccording to data\b/gi, /\breported\b/gi, /\bstated\b/gi, /\bannounced\b/gi,
  /\bcited\b/gi, /\bresearch shows\b/gi, /\bin 20\d\d\b/gi, /\b\d+%/gi,
  /\$\d+/gi, /\bapproximate\b/gi, /\bon \w+ \d+\b/gi,
];

export function detectObjectivity(text: string, lang: string) {
  const opMarkers = lang === "id" ? OPINION_ID : OPINION_EN;
  const factMarkers = lang === "id" ? FACTUAL_ID : FACTUAL_EN;

  const opinionHits: string[] = [];
  const factualHits: string[] = [];

  for (const re of opMarkers) {
    for (const m of text.matchAll(re)) opinionHits.push(m[0].toLowerCase());
  }
  for (const re of factMarkers) {
    for (const m of text.matchAll(re)) factualHits.push(m[0].toLowerCase());
  }

  const quotes = (text.match(/["']([^"']{8,})["']/g) ?? []).length;
  if (quotes > 0) factualHits.push(`${quotes} kutipan langsung`);

  const opinionCount = opinionHits.length;
  const factualCount = factualHits.length;
  const score = Math.max(0, Math.min(1, 0.5 + factualCount * 0.1 - opinionCount * 0.15));

  const reasons: string[] = [];
  if (score >= 0.7) {
    reasons.push("Teks menggunakan banyak kutipan langsung dan/atau referensi data.");
  } else if (score <= 0.4) {
    reasons.push("Teks mengandung bahasa subjektif atau opini personal yang kuat.");
  } else {
    reasons.push("Teks memiliki campuran antara gaya pelaporan faktual dan opini.");
  }

  return {
    score: Number(score.toFixed(2)),
    details: {
      opinion_count: opinionCount,
      factual_count: factualCount,
      opinion_indicators_found: Array.from(new Set(opinionHits)),
      factual_indicators_found: Array.from(new Set(factualHits)),
      reasons,
    },
  };
}

// ---------------------------------------------------------------------------
// 5. Full Multilingual Analysis Pipeline
// ---------------------------------------------------------------------------

export function runFullAnalysis(text: string, title?: string | null, languageOverride?: string | null, topKeywords = 10) {
  const cleaned = text.trim();
  if (cleaned.length < 5) {
    throw new Error("Teks artikel terlalu pendek untuk dianalisis.");
  }

  const langInfo = detectLanguage(cleaned, languageOverride);
  if (!langInfo.supported) {
    return {
      supported: false as const,
      language: langInfo,
    };
  }

  const lang = langInfo.code as "id" | "en";
  const catInput = title ? `${title} ${cleaned.slice(0, 2000)}` : cleaned.slice(0, 2500);
  const catPred = predictLinearModel(lang === "id" ? "category_id" : "category_en", catInput);
  const sentPred = predictLinearModel(lang === "id" ? "sentiment_id" : "sentiment_en", cleaned.slice(0, 4000));
  const keywords = extractKeywords(cleaned, topKeywords, lang);
  const entities = extractEntities(cleaned, lang);
  const clickbait = detectClickbait(title, cleaned, lang);
  const objectivity = detectObjectivity(cleaned, lang);

  return {
    supported: true as const,
    language: langInfo,
    category: {
      category: catPred.label,
      confidence: catPred.confidence,
      all_scores: catPred.all_scores,
    },
    sentiment: {
      sentiment: sentPred.label,
      confidence: sentPred.confidence,
      all_scores: sentPred.all_scores,
      model: sentPred.model,
    },
    keywords,
    entities,
    clickbait,
    objectivity,
  };
}
