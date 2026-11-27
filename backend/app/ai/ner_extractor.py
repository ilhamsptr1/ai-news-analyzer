"""
Named Entity Recognition Extractor (Phase 4B-3 + Lightweight Serverless Mode)

Multilingual support for Indonesian and English.
- Serverless / fast mode (USE_LIGHTWEIGHT_NER=1 or when torch/transformers/spacy
  are unavailable): deterministic rule + context + gazetteer NER (<10ms, zero GPU/PyTorch).
- Full local mode (when USE_LIGHTWEIGHT_NER=0 and packages are installed):
  - Indonesian: Hugging Face transformers pipeline (cahya/bert-base-indonesian-NER)
  - English: spaCy (en_core_web_sm)
"""

import logging
import os
import re
import string
from functools import lru_cache

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Lightweight NER lexicons & patterns (Indonesian + English)
# ---------------------------------------------------------------------------

_STOP_CAPITALIZED = {
    # Indonesian sentence starters, days, months, generic words
    "namun", "menurut", "terkait", "sementara", "selain", "meski", "meskipun",
    "dalam", "pada", "untuk", "sebagai", "karena", "sedangkan", "sebelumnya",
    "adapun", "hingga", "saat", "ketika", "berdasarkan", "melalui", "dengan",
    "para", "dia", "kami", "kita", "mereka", "saya", "anda", "beliau", "ini",
    "itu", "tersebut", "akan", "telah", "sudah", "belum", "tidak", "bukan",
    "hanya", "juga", "bahkan", "yakni", "yaitu", "adalah", "bahwa", "agar",
    "supaya", "jika", "apabila", "kalau", "seperti", "antara", "sekitar",
    "hingga", "sampai", "setelah", "sebelum", "selama", "sejak", "atas",
    "bawah", "depan", "belakang", "harapan", "harapannya", "sebenarnya",
    "akhirnya", "awalnya", "terbaru", "breaking", "news", "baca", "simak",
    "lihat", "saksikan", "foto", "video", "artikel", "berita", "laporan",
    "warga", "masyarakat", "publik", "rakyat", "orang", "pihak", "kasus",
    "perkara", "hukum", "proses", "sidang", "keputusan", "langkah",
    "senin", "selasa", "rabu", "kamis", "jumat", "sabtu", "minggu",
    "januari", "februari", "maret", "april", "mei", "juni", "juli",
    "agustus", "september", "oktober", "november", "desember",
    # English sentence starters, days, months
    "the", "this", "that", "these", "those", "however", "according",
    "meanwhile", "after", "before", "during", "while", "when", "where",
    "what", "which", "who", "whom", "whose", "why", "how", "although",
    "because", "since", "unless", "until", "despite", "besides", "furthermore",
    "moreover", "therefore", "thus", "hence", "also", "still", "yet", "but",
    "and", "for", "nor", "from", "into", "over", "under", "about", "above",
    "below", "between", "through", "monday", "tuesday", "wednesday", "thursday",
    "friday", "saturday", "sunday", "january", "february", "march", "june",
    "july", "august", "october", "december", "they", "their", "there", "here",
    "some", "many", "most", "more", "other", "such", "each", "every", "both",
}

_PERSON_PREFIXES = {
    "presiden", "wapres", "menteri", "menkominfo", "menkeu", "menlu", "menhan",
    "mendagri", "menkes", "mendikbud", "menkumham", "menko", "kapolri", "wakapolri",
    "panglima", "jenderal", "komjen", "irjen", "brigjen", "kombes", "akbp", "akp",
    "ketum", "ketua", "wakil", "direktur", "dirut", "komisaris", "gubernur",
    "bupati", "walikota", "hakim", "jaksa", "pengacara", "tersangka", "terdakwa",
    "saksi", "korban", "pelatih", "pemain", "aktor", "aktris", "penyanyi",
    "prof", "dr", "drs", "ir", "kh", "ustaz", "ustadz", "habib", "hj",
    "president", "minister", "general", "governor", "mayor", "senator",
    "congressman", "judge", "attorney", "ceo", "cfo", "cto", "founder",
    "director", "chairman", "chief", "mr", "ms", "mrs", "sir", "lord", "coach",
    "eks", "mantan", "former",
}

_ORG_KEYWORDS = {
    "pt", "cv", "tbk", "bumn", "bumd", "polri", "bareskrim", "polda", "polres",
    "polsek", "tni", "kpk", "dpr", "mpr", "dpd", "mk", "ma", "ky", "ptun", "pn",
    "kejagung", "kejaksaan", "kementerian", "kemenkeu", "kemendagri", "kemlu",
    "kemenkes", "kemendikbud", "kemenkominfo", "komdigi", "bpk", "ojk", "bi",
    "bps", "bmkg", "bnpb", "basarnas", "kpu", "bawaslu", "projo", "pdip",
    "gerindra", "golkar", "nasdem", "pkb", "pks", "pan", "demokrat", "ppp", "psi",
    "pertamina", "pln", "telkom", "bri", "bca", "bni", "mandiri", "garuda",
    "gojek", "goto", "tokopedia", "shopee", "grab", "traveloka", "bukalapak",
    "google", "apple", "microsoft", "meta", "openai", "tesla", "amazon", "nvidia",
    "samsung", "sony", "toyota", "honda", "fifa", "pssi", "afc", "uefa", "nba",
    "pbb", "un", "who", "imf", "asean", "nato", "eu", "fbi", "cia", "nasa", "sec",
    "universitas", "institut", "politeknik", "sekolah", "partai", "yayasan",
    "lembaga", "badan", "komisi", "dewan", "pengadilan", "mahkamah", "bank",
    "rumah sakit", "rsud", "rscm", "inc", "corp", "corporation", "ltd", "llc",
    "group", "holdings", "university", "institute", "foundation", "council",
    "committee", "commission", "ministry", "department", "agency", "authority",
    "police", "army", "navy", "court", "parliament", "congress", "senate",
    "inews", "detik", "kompas", "tempo", "cnn", "cnbc", "reuters", "bloomberg",
    "bbc", "liputan6", "tribun", "kumparan", "antara", "republika", "merdeka",
    "komunikasi", "informatika", "keuangan", "pendidikan", "kesehatan", "pertahanan",
}

_LOC_KEYWORDS = {
    "jakarta", "bandung", "surabaya", "medan", "semarang", "makassar",
    "yogyakarta", "jogja", "solo", "surakarta", "bali", "denpasar", "balikpapan",
    "samarinda", "banjarmasin", "pontianak", "manado", "palembang", "lampung",
    "padang", "pekanbaru", "batam", "tangerang", "bekasi", "depok", "bogor",
    "malang", "aceh", "papua", "maluku", "kalimantan", "sumatera", "sumatra",
    "sulawesi", "jawa", "banten", "ntb", "ntt", "lombok", "ikn", "nusantara",
    "indonesia", "singapura", "singapore", "malaysia", "thailand", "vietnam",
    "filipina", "philippines", "brunei", "myanmar", "kamboja", "laos",
    "australia", "selandia", "amerika", "usa", "china", "tiongkok", "jepang",
    "japan", "korea", "india", "pakistan", "inggris", "britain", "prancis",
    "france", "jerman", "germany", "italia", "italy", "spanyol", "spain",
    "belanda", "rusia", "russia", "ukraina", "ukraine", "palestina", "palestine",
    "israel", "gaza", "iran", "irak", "suriah", "turki", "mesir", "arab",
    "saudi", "qatar", "dubai", "uae", "kanada", "canada", "meksiko", "brasil",
    "brazil", "london", "paris", "berlin", "tokyo", "beijing", "shanghai",
    "seoul", "moskow", "moscow", "washington", "california", "texas", "florida",
    "manhattan", "brooklyn", "sydney", "melbourne", "jelambar", "senayan",
    "menteng", "kemang", "sudirman", "thamrin", "kuningan", "monas",
}

_LOC_PREFIXES = {
    "kota", "kabupaten", "provinsi", "kecamatan", "kelurahan", "desa", "jalan",
    "jl", "masjid", "gereja", "bandara", "pelabuhan", "stasiun", "terminal",
    "gunung", "sungai", "danau", "pulau", "laut", "selat", "teluk", "pantai",
    "kawasan", "wilayah", "daerah", "dki", "city", "county", "state", "mount",
    "river", "lake", "island", "street", "avenue", "airport", "port",
}

_CONNECTORS = {"of", "the", "and", "for", "van", "von", "bin", "binti", "al", "el", "de", "da", "di"}

_CANDIDATE_RE = re.compile(
    r"\b(?:[A-Z][a-zA-Z0-9'-]+)(?:\s+(?:(?:[A-Z][a-zA-Z0-9'-]+)|(?:dan|of|the|van|bin|binti|al|de)\s+[A-Z][a-zA-Z0-9'-]+)){0,4}\b"
)


class NERExtractor:
    """
    Singleton wrapper for NER models.
    Uses lightweight rule+gazetteer NER on serverless or when heavy ML libs
    are unavailable; supports BERT/spaCy locally when explicitly enabled.
    """

    def __init__(self):
        self._id_pipeline = None
        self._en_nlp = None

    @staticmethod
    def _use_lightweight() -> bool:
        flag = os.environ.get("USE_LIGHTWEIGHT_NER", "").strip().lower()
        if flag in ("1", "true", "yes"):
            return True
        if os.environ.get("VERCEL") or os.environ.get("AWS_LAMBDA_FUNCTION_NAME"):
            return True
        if flag in ("0", "false", "no"):
            return False
        # Default to fast lightweight NER if transformers/torch aren't installed
        try:
            import transformers  # noqa: F401
            import torch  # noqa: F401
            return False
        except ImportError:
            return True

    def _load_indonesian(self):
        if self._id_pipeline is None:
            logger.info("Loading Indonesian NER model (cahya/bert-base-indonesian-NER)...")
            from transformers import pipeline
            self._id_pipeline = pipeline(
                "ner",
                model="cahya/bert-base-indonesian-NER",
                aggregation_strategy="simple",
            )
            logger.info("Indonesian NER model loaded.")
        return self._id_pipeline

    def _load_english(self):
        if self._en_nlp is None:
            logger.info("Loading English NER model (en_core_web_sm)...")
            import spacy
            self._en_nlp = spacy.load("en_core_web_sm")
            logger.info("English NER model loaded.")
        return self._en_nlp

    @staticmethod
    def _is_valid_entity(text: str, label: str) -> bool:
        text = text.strip()
        if len(text) <= 1:
            return False

        if text.replace(".", "").replace(",", "").isdigit():
            return False

        if all(c in string.punctuation or c.isspace() for c in text):
            return False

        text_lower = text.lower()
        if any(text_lower.startswith(prefix) for prefix in ["rp", "us$", "$", "€"]):
            remainder = (
                text_lower.replace("rp", "")
                .replace("us$", "")
                .replace("$", "")
                .replace("€", "")
                .strip()
            )
            if (
                remainder.replace(".", "")
                .replace(",", "")
                .replace("triliun", "")
                .replace("miliar", "")
                .replace("juta", "")
                .strip()
                .isdigit()
            ):
                return False

        if "persen" in text_lower or "%" in text:
            remainder = text_lower.replace("persen", "").replace("%", "").strip()
            if remainder.replace(".", "").replace(",", "").isdigit():
                return False

        magnitude_remainder = (
            text_lower.replace("triliun", "")
            .replace("miliar", "")
            .replace("juta", "")
            .replace("ribu", "")
            .strip()
        )
        if magnitude_remainder.replace(".", "").replace(",", "").isdigit():
            return False

        alpha_chars = [c for c in text if c.isalpha()]
        if len(alpha_chars) < 2:
            return False

        if len(text) <= 4 and text == text.lower() and text.isalpha():
            return False

        generic_nouns = {
            "ruang", "pelaksana", "presiden", "gubernur", "menteri", "direktur",
            "kantor", "pusat", "area", "kawasan", "wilayah", "daerah", "kota",
            "kabupaten", "provinsi", "negara", "jalan", "gedung", "lantai",
            "salinan", "keluaran", "pejabat", "koordinator", "kepala", "wakil",
            "ketua", "umum", "mantan", "jenderal", "kapolri", "hakim", "jaksa",
            "retail", "street", "central", "walk", "center", "plaza", "office",
            "building", "floor", "road", "avenue", "district", "region",
        }
        if text_lower in generic_nouns:
            return False

        return True

    @staticmethod
    def _map_label(label: str) -> str | None:
        label = label.upper()
        if label in ("PERSON", "PER"):
            return "PERSON"
        elif label in ("ORG", "ORGANIZATION"):
            return "ORGANIZATION"
        elif label in ("GPE", "LOC", "LOCATION"):
            return "LOCATION"
        return None

    def _extract_lightweight(self, text: str, language: str) -> dict:
        """
        Fast, deterministic multilingual NER extracting PERSON, ORGANIZATION,
        and LOCATION from Indonesian and English news text.
        """
        entities: list[dict] = []
        safe_text = text[:15000]

        for match in _CANDIDATE_RE.finditer(safe_text):
            raw_phrase = match.group(0).strip(" .,:;\"'()[]{}")
            start_idx = match.start()
            end_idx = match.end()

            if not raw_phrase or len(raw_phrase) < 2:
                continue

            words = raw_phrase.split()
            # Strip leading stopword/title words if phrase starts with a sentence-initial stopword
            while words and words[0].lower().rstrip(".") in _STOP_CAPITALIZED:
                removed = words.pop(0)
                start_idx += len(removed) + 1
            if not words:
                continue

            # Track if a person title prefix was part of the phrase
            had_person_prefix = False
            while words and words[0].lower().rstrip(".") in _PERSON_PREFIXES:
                had_person_prefix = True
                removed = words.pop(0)
                start_idx += len(removed) + 1
            if not words:
                continue

            phrase = " ".join(words).strip(" .,:;\"'()[]{}")
            if not phrase or len(phrase) < 2:
                continue

            phrase_lower = phrase.lower()
            tokens_lower = [w.lower().rstrip(".") for w in words]

            if phrase_lower in _STOP_CAPITALIZED:
                continue

            # Inspect immediate left context (up to 40 chars before entity)
            left_ctx = safe_text[max(0, start_idx - 40):start_idx].lower()
            left_tokens = re.findall(r"[a-z]+", left_ctx)
            prev_word = left_tokens[-1] if left_tokens else ""
            prev_two = left_tokens[-2:] if len(left_tokens) >= 2 else left_tokens

            label: str | None = None
            score = 0.80

            # 1. Check ORGANIZATION
            if (
                phrase_lower in _ORG_KEYWORDS
                or any(t in _ORG_KEYWORDS for t in tokens_lower)
                or (len(words) == 1 and phrase.isupper() and 2 <= len(phrase) <= 7 and phrase_lower not in _LOC_KEYWORDS)
            ):
                label = "ORGANIZATION"
                score = 0.88 if any(t in _ORG_KEYWORDS for t in tokens_lower) else 0.78

            # 2. Check LOCATION
            elif (
                phrase_lower in _LOC_KEYWORDS
                or tokens_lower[0] in _LOC_PREFIXES
                or any(t in _LOC_KEYWORDS for t in tokens_lower)
                or (prev_word in ("di", "ke", "dari", "in", "at", "from") and len(words) <= 3 and not had_person_prefix and prev_word not in ("menurut",))
            ):
                # Prefer PERSON if strongly prefixed with a person title (e.g., "Gubernur Jakarta Anies")
                if had_person_prefix and not any(t in _LOC_KEYWORDS for t in tokens_lower):
                    label = "PERSON"
                    score = 0.86
                elif phrase_lower in _LOC_KEYWORDS or tokens_lower[0] in _LOC_PREFIXES or any(t in _LOC_KEYWORDS for t in tokens_lower):
                    label = "LOCATION"
                    score = 0.87
                elif len(words) >= 2:
                    label = "LOCATION"
                    score = 0.75

            # 3. Check PERSON (title prefix, reporting verb context, or 2-4 capitalized words)
            elif (
                had_person_prefix
                or any(w in _PERSON_PREFIXES for w in prev_two)
                or prev_word in ("kata", "ujar", "ucap", "ungkap", "tegas", "jelas", "tambah", "sebut", "menurut", "oleh", "said")
                or (2 <= len(words) <= 4 and all(w[0].isupper() or w.lower() in _CONNECTORS for w in words))
            ):
                label = "PERSON"
                score = 0.89 if (had_person_prefix or any(w in _PERSON_PREFIXES for w in prev_two)) else 0.81

            if not label:
                continue

            if self._is_valid_entity(phrase, label):
                entities.append({
                    "text": phrase[:500],
                    "label": label,
                    "start": max(0, start_idx),
                    "end": max(0, end_idx),
                    "score": round(score, 4),
                })

        unique_entities = self.get_unique_entities(entities)
        # Keep top 30 most confident entities
        unique_entities.sort(key=lambda e: -(e.get("score") or 0.0))
        unique_entities = unique_entities[:30]

        return {
            "language": language,
            "model": "lightweight-multilingual-ner-v1",
            "entities": unique_entities,
        }

    def extract(self, text: str, language: str) -> dict:
        """
        Extract named entities from the given text.
        """
        if not text or not isinstance(text, str):
            raise ValueError("text must be a non-empty string")
        if language not in ("id", "en"):
            raise ValueError("language must be 'id' or 'en'")

        if self._use_lightweight():
            return self._extract_lightweight(text, language)

        entities = []
        try:
            if language == "id":
                model = self._load_indonesian()
                model_name = "cahya/bert-base-indonesian-NER"
                safe_text = text[:2000]

                raw_ents = model(safe_text)
                for ent in raw_ents:
                    start_idx = ent["start"]
                    end_idx = ent["end"]
                    text_slice = safe_text[start_idx:end_idx]
                    label = ent["entity_group"]

                    if self._is_valid_entity(text_slice, label):
                        mapped_label = self._map_label(label)
                        if mapped_label:
                            entities.append({
                                "text": text_slice[:500],
                                "label": mapped_label,
                                "start": start_idx,
                                "end": end_idx,
                                "score": round(float(ent["score"]), 4),
                            })
            else:
                model = self._load_english()
                model_name = "en_core_web_sm"
                doc = model(text)
                for ent in doc.ents:
                    if self._is_valid_entity(ent.text, ent.label_):
                        mapped_label = self._map_label(ent.label_)
                        if mapped_label:
                            entities.append({
                                "text": ent.text[:500],
                                "label": mapped_label,
                                "start": ent.start_char,
                                "end": ent.end_char,
                                "score": None,
                            })
        except Exception as exc:
            logger.warning("Heavy NER model unavailable (%s); using lightweight NER.", exc)
            return self._extract_lightweight(text, language)

        unique_entities = self.get_unique_entities(entities)

        return {
            "language": language,
            "model": model_name,
            "entities": unique_entities,
        }

    @staticmethod
    def get_unique_entities(entities: list[dict]) -> list[dict]:
        """
        Deduplicates a list of entities based on text and label, keeping the highest score.
        """
        unique = {}
        for ent in entities:
            norm_text = ent["text"].strip().lower()
            norm_label = ent["label"].upper()
            key = (norm_text, norm_label)

            if key not in unique:
                unique[key] = ent
            else:
                existing_score = unique[key].get("score")
                new_score = ent.get("score")

                if new_score is not None:
                    if existing_score is None or new_score > existing_score:
                        unique[key] = ent

        return list(unique.values())

    @staticmethod
    def group_by_label(entities: list[dict]) -> dict[str, list[str]]:
        unique_ents = NERExtractor.get_unique_entities(entities)
        groups = {}
        for ent in unique_ents:
            label = ent["label"]
            if label not in groups:
                groups[label] = []
            if ent["text"] not in groups[label]:
                groups[label].append(ent["text"])
        return groups


@lru_cache(maxsize=1)
def get_ner_extractor() -> NERExtractor:
    """Singleton getter for NERExtractor."""
    return NERExtractor()
