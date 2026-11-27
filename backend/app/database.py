"""
AI News Analyzer - Database Configuration

Supports PostgreSQL (local or cloud) with automatic SQLite fallback
for serverless environments (Vercel) or when a remote database is paused/unreachable.
"""

from collections.abc import Generator
import logging
import os
from pathlib import Path

from sqlalchemy import create_engine, event, text
from sqlalchemy.engine import Engine
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from app.config import settings

logger = logging.getLogger(__name__)


class Base(DeclarativeBase):
    """Base class for all SQLAlchemy ORM models."""

    pass


def _is_serverless() -> bool:
    return bool(os.environ.get("VERCEL") or os.environ.get("AWS_LAMBDA_FUNCTION_NAME"))


def _get_sqlite_fallback_url() -> str:
    if _is_serverless():
        return "sqlite:////tmp/ai_news_analyzer.db"
    db_path = Path(__file__).resolve().parent.parent / "ai_news_analyzer.db"
    return f"sqlite:///{db_path.as_posix()}"


def _normalize_db_url(url: str) -> str:
    url = (url or "").strip()
    if url.startswith("postgres://"):
        return url.replace("postgres://", "postgresql+psycopg://", 1)
    if url.startswith("postgresql://") and "+psycopg" not in url:
        return url.replace("postgresql://", "postgresql+psycopg://", 1)
    return url


def _build_engine(url: str) -> Engine:
    normalized = _normalize_db_url(url)
    is_sqlite = normalized.startswith("sqlite")

    if is_sqlite:
        eng = create_engine(
            normalized,
            echo=False,
            connect_args={"check_same_thread": False},
        )

        @event.listens_for(eng, "connect")
        def _set_sqlite_pragma(dbapi_connection, _connection_record):
            cursor = dbapi_connection.cursor()
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.close()

        return eng

    return create_engine(
        normalized,
        echo=False,
        pool_pre_ping=True,
        pool_size=5,
        max_overflow=10,
        connect_args={"connect_timeout": 5},
    )


def _init_resilient_engine() -> tuple[Engine, str]:
    configured_url = _normalize_db_url(os.environ.get("DATABASE_URL") or settings.database_url)

    # On serverless (Vercel), never attempt to reach localhost PostgreSQL
    if _is_serverless() and (
        not configured_url
        or "localhost" in configured_url
        or "127.0.0.1" in configured_url
    ):
        fallback_url = _get_sqlite_fallback_url()
        logger.info("Serverless runtime without remote DATABASE_URL; using SQLite at %s", fallback_url)
        return _build_engine(fallback_url), fallback_url

    if configured_url.startswith("sqlite"):
        return _build_engine(configured_url), configured_url

    try:
        eng = _build_engine(configured_url)
        with eng.connect() as conn:
            conn.execute(text("SELECT 1"))
        logger.info("Connected to primary database successfully.")
        return eng, configured_url
    except Exception as exc:
        fallback_url = _get_sqlite_fallback_url()
        logger.warning(
            "Primary database unreachable (%s). Falling back to SQLite at %s",
            exc,
            fallback_url,
        )
        return _build_engine(fallback_url), fallback_url


engine, active_database_url = _init_resilient_engine()

SessionLocal = sessionmaker(
    bind=engine,
    autocommit=False,
    autoflush=False,
    expire_on_commit=False,
)

_tables_initialized = False


def ensure_tables_initialized() -> None:
    """Ensure all ORM tables exist (essential for SQLite and fresh databases)."""
    global _tables_initialized
    if _tables_initialized:
        return
    # Import models so they register with Base.metadata
    from app.models import analysis, article, entity, keyword  # noqa: F401

    try:
        Base.metadata.create_all(bind=engine)
        _tables_initialized = True
    except Exception as exc:
        logger.error("Failed to initialize database tables: %s", exc)


def switch_to_sqlite_fallback() -> None:
    """Switch active engine to SQLite if primary Postgres fails mid-runtime."""
    global engine, active_database_url, SessionLocal, _tables_initialized
    if active_database_url.startswith("sqlite"):
        return
    fallback_url = _get_sqlite_fallback_url()
    logger.warning("Switching database mid-runtime to SQLite fallback: %s", fallback_url)
    engine = _build_engine(fallback_url)
    active_database_url = fallback_url
    SessionLocal = sessionmaker(
        bind=engine,
        autocommit=False,
        autoflush=False,
        expire_on_commit=False,
    )
    _tables_initialized = False
    ensure_tables_initialized()


def get_db() -> Generator[Session, None, None]:
    """Yield a database session and ensure it is closed after the request."""
    ensure_tables_initialized()
    db = SessionLocal()
    try:
        yield db
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


def check_db_connection() -> bool:
    """Return True if database is reachable, False otherwise."""
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
        return True
    except Exception:
        return False
