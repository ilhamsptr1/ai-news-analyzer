"""
AI News Analyzer — Articles Router

Endpoints:
    POST   /api/articles/extract   Extract & save article from URL
    POST   /api/articles           Create article manually
    GET    /api/articles           List articles (paginated)
    GET    /api/articles/{id}      Get article by ID
    DELETE /api/articles/{id}      Delete article by ID
"""

import logging

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session

from app.database import SessionLocal, get_db, switch_to_sqlite_fallback
from app.schemas.article import (
    ArticleCreate,
    ArticleExtractRequest,
    ArticleListResponse,
    ArticleResponse,
)
from app.schemas.analyze import (
    ArticleAnalyzeRequest, 
    ArticleAnalyzeResponse, 
    UnsupportedLanguageResponse
)
from app.ai.multilingual_analyzer import get_multilingual_analyzer
from app.schemas.analysis import AnalysisCreate, AnalysisKeywordCreate, AnalysisEntityCreate
from app.services.analysis_service import create_analysis
from app.services.article_extractor import (
    ExtractionError,
    FetchError,
    TimeoutError,
    extract_article,
)
from app.services.article_service import (
    create_article,
    create_article_from_extraction,
    delete_article,
    get_article_by_id,
    get_articles,
)
from app.utils.url_validator import SSRFBlockedError, URLValidationError, validate_url

logger = logging.getLogger(__name__)
router = APIRouter()


# ---------------------------------------------------------------------------
# POST /api/articles/extract
# ---------------------------------------------------------------------------


@router.post(
    "/extract",
    response_model=ArticleResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Extract Article from URL",
    description=(
        "Fetch a public news article URL, extract its content using Trafilatura "
        "(with BeautifulSoup fallback), and persist it to the database. "
        "Returns 200 if the URL was already extracted previously."
    ),
    tags=["Articles"],
    responses={
        201: {"description": "Article extracted and saved"},
        200: {"description": "Article already exists (duplicate URL)"},
        400: {"description": "Invalid or blocked URL"},
        422: {"description": "Content could not be extracted"},
        502: {"description": "Remote server error"},
        504: {"description": "Request timed out"},
    },
)
def extract_article_endpoint(
    payload: ArticleExtractRequest,
    db: Session = Depends(get_db),
):
    """
    Route handler for article extraction.

    - Validates URL (scheme, SSRF)
    - Fetches + extracts article
    - Saves to database (or returns existing if duplicate)
    """
    # Step 1 — URL validation + SSRF protection
    try:
        safe_url = validate_url(payload.url)
    except SSRFBlockedError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"URL not allowed: {exc}",
        )
    except URLValidationError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid URL: {exc}",
        )

    # Step 2 — Fetch + extract
    try:
        result = extract_article(safe_url)
    except TimeoutError:
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail="Situs berita sumber terlalu lama merespons (timeout). Silakan coba lagi.",
        )
    except FetchError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc) or "Tidak dapat menghubungi situs berita sumber.",
        )
    except ExtractionError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=(
                "Konten artikel tidak dapat diekstrak. "
                "Halaman mungkin berbayar (paywall), hanya berisi video, atau butuh JavaScript."
            ),
        )
    except Exception as exc:
        logger.error("Unexpected extraction error for %s: %s", safe_url, exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Terjadi kesalahan tak terduga saat mengekstrak artikel.",
        )

    # Step 3 — Persist (handle duplicates, auto-fallback to SQLite if primary DB fails)
    try:
        article, created = create_article_from_extraction(db, result)
    except Exception as exc:
        logger.warning("Primary DB failed saving article (%s); retrying with SQLite fallback.", exc)
        try:
            switch_to_sqlite_fallback()
            with SessionLocal() as fallback_db:
                article, created = create_article_from_extraction(fallback_db, result)
        except Exception as fallback_exc:
            logger.error("Database error saving article %s: %s", safe_url, fallback_exc)
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Gagal menyimpan artikel ke database.",
            )

    # Return 200 for existing articles, 201 for new ones
    if not created:
        from fastapi.responses import JSONResponse
        from app.schemas.article import ArticleResponse as AR
        return JSONResponse(
            status_code=status.HTTP_200_OK,
            content=AR.model_validate(article).model_dump(mode="json"),
        )

    return article


# ---------------------------------------------------------------------------
# POST /api/articles  (manual creation)
# ---------------------------------------------------------------------------


@router.post(
    "",
    response_model=ArticleResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Create Article",
    description="Manually store a news article in the database.",
    tags=["Articles"],
)
def create_article_endpoint(
    payload: ArticleCreate,
    db: Session = Depends(get_db),
) -> ArticleResponse:
    try:
        article = create_article(db, payload)
        return article
    except Exception as exc:
        logger.error("Error creating article: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to create article.",
        )


# ---------------------------------------------------------------------------
# GET /api/articles
# ---------------------------------------------------------------------------


@router.get(
    "",
    response_model=ArticleListResponse,
    summary="List Articles",
    description="Retrieve a paginated list of all stored articles.",
    tags=["Articles"],
)
def list_articles_endpoint(
    skip: int = Query(default=0, ge=0, description="Number of records to skip"),
    limit: int = Query(default=20, ge=1, le=100, description="Max records to return"),
    db: Session = Depends(get_db),
) -> ArticleListResponse:
    articles, total = get_articles(db, skip=skip, limit=limit)
    return ArticleListResponse(total=total, articles=articles)


# ---------------------------------------------------------------------------
# GET /api/articles/{id}
# ---------------------------------------------------------------------------


@router.get(
    "/{article_id}",
    response_model=ArticleResponse,
    summary="Get Article",
    description="Retrieve a single article by its ID.",
    tags=["Articles"],
)
def get_article_endpoint(
    article_id: int,
    db: Session = Depends(get_db),
) -> ArticleResponse:
    article = get_article_by_id(db, article_id)
    if article is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Article with id={article_id} not found.",
        )
    return article


# ---------------------------------------------------------------------------
# DELETE /api/articles/{id}
# ---------------------------------------------------------------------------


@router.delete(
    "/{article_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete Article",
    description="Delete an article and all its associated analyses.",
    tags=["Articles"],
)
def delete_article_endpoint(
    article_id: int,
    db: Session = Depends(get_db),
) -> None:
    deleted = delete_article(db, article_id)
    if not deleted:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Article with id={article_id} not found.",
        )

# ---------------------------------------------------------------------------
# POST /api/articles/analyze
# ---------------------------------------------------------------------------


@router.post(
    "/analyze",
    response_model=ArticleAnalyzeResponse | UnsupportedLanguageResponse,
    status_code=status.HTTP_200_OK,
    summary="Full Article Analysis Pipeline",
    description="Extracts an article and runs the full AI analysis pipeline.",
    tags=["Articles", "AI Analysis"],
)
def analyze_article_pipeline_endpoint(
    payload: ArticleAnalyzeRequest,
    db: Session = Depends(get_db),
):
    # Step 1 — URL validation + SSRF protection
    try:
        safe_url = validate_url(payload.url)
    except SSRFBlockedError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"URL not allowed: {exc}",
        )
    except URLValidationError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid URL: {exc}",
        )

    # Step 2 — Fetch + extract
    try:
        result = extract_article(safe_url)
    except TimeoutError:
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail="Situs berita sumber terlalu lama merespons (timeout). Silakan coba lagi.",
        )
    except FetchError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc) or "Tidak dapat menghubungi situs berita sumber.",
        )
    except ExtractionError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=(
                "Konten artikel tidak dapat diekstrak. "
                "Halaman mungkin berbayar (paywall), hanya berisi video, atau butuh JavaScript."
            ),
        )
    except Exception as exc:
        logger.error("Unexpected extraction error for %s: %s", safe_url, exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Terjadi kesalahan tak terduga saat mengekstrak artikel.",
        )

    # Step 3 — Persist Article (auto-fallback to SQLite if primary DB fails)
    active_db = db
    fallback_session = None
    try:
        article, created = create_article_from_extraction(active_db, result)
    except Exception as exc:
        logger.warning("Primary DB failed saving article (%s); switching to SQLite fallback.", exc)
        try:
            switch_to_sqlite_fallback()
            fallback_session = SessionLocal()
            active_db = fallback_session
            article, created = create_article_from_extraction(active_db, result)
        except Exception as fallback_exc:
            if fallback_session is not None:
                fallback_session.close()
            logger.error("Database error saving article %s: %s", safe_url, fallback_exc)
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Gagal menyimpan artikel ke database.",
            )

    try:
        # Step 4 - ML Analysis Pipeline
        analyzer = get_multilingual_analyzer()
        analysis_result = analyzer.analyze(text=article.content, title=article.title, top_keywords=payload.top_keywords)

        # Step 5 - Check if Unsupported
        if not analysis_result["supported"]:
            return UnsupportedLanguageResponse(
                language=analysis_result["language"],
                message="Bahasa artikel tidak didukung. Saat ini AI News Analyzer mendukung Bahasa Indonesia (id) dan Bahasa Inggris (en)."
            )

        # Step 6 - Save Analysis to DB
        keywords_payload = [
            AnalysisKeywordCreate(
                keyword=k["keyword"][:255],
                score=k["score"],
                rank=i + 1,
                method=analysis_result["keywords"]["method"]
            )
            for i, k in enumerate(analysis_result["keywords"]["keywords"])
        ]

        entities_payload = [
            AnalysisEntityCreate(
                text=e["text"][:500],
                label=e["label"],
                start_position=e.get("start_position", e.get("start", 0)),
                end_position=e.get("end_position", e.get("end", 0)),
                score=e.get("score")
            )
            for e in analysis_result["entities"]["entities"]
        ]

        analysis_payload = AnalysisCreate(
            article_id=article.id,
            language_code=analysis_result["language"]["code"],
            language_name=analysis_result["language"]["language_name"],
            language_confidence=analysis_result["language"]["confidence"],
            category=analysis_result["category"]["category"],
            category_confidence=analysis_result["category"]["confidence"],
            sentiment=analysis_result["sentiment"]["sentiment"],
            sentiment_confidence=analysis_result["sentiment"]["confidence"],
            clickbait_score=analysis_result.get("clickbait", {}).get("score", 0.0),
            objectivity_score=analysis_result.get("objectivity", {}).get("score", 0.5),
            objectivity_details=analysis_result.get("objectivity", {}).get("details", {}),
            word_count=article.word_count,
            reading_time=article.reading_time,
            model_versions={
                "ner": analysis_result["entities"]["model"],
                "sentiment": analysis_result["sentiment"].get("model", "Unknown")
            },
            keywords=keywords_payload,
            entities=entities_payload
        )

        try:
            saved_analysis = create_analysis(active_db, analysis_payload)
        except Exception as exc:
            logger.error("Database error saving analysis for article %s: %s", article.id, exc)
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Gagal menyimpan hasil analisis ke database.",
            )

        # Step 7 - Return Combined Payload
        from app.schemas.article import ArticleResponse
        from app.schemas.analysis import AnalysisResponse

        return ArticleAnalyzeResponse(
            article=ArticleResponse.model_validate(article),
            analysis=AnalysisResponse.model_validate(saved_analysis)
        )
    finally:
        if fallback_session is not None:
            fallback_session.close()
