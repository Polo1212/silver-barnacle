"""SQLAlchemy models. Works on SQLite (default) and PostgreSQL (set DATABASE_URL)."""
import os, uuid
from datetime import datetime, timezone
from sqlalchemy import Boolean, Column, DateTime, ForeignKey, Integer, String, Text, create_engine
from sqlalchemy.orm import declarative_base, sessionmaker

DATABASE_URL = os.environ.get("DATABASE_URL", "sqlite:///./global_command_ai.db")
# Managed Postgres providers (Fly, Render, Heroku-style) hand out postgres://
# or postgresql:// URLs; SQLAlchemy needs the driver named explicitly.
if DATABASE_URL.startswith("postgres://"):
    DATABASE_URL = "postgresql+psycopg2://" + DATABASE_URL[len("postgres://"):]
elif DATABASE_URL.startswith("postgresql://"):
    DATABASE_URL = "postgresql+psycopg2://" + DATABASE_URL[len("postgresql://"):]
connect_args = {"check_same_thread": False} if DATABASE_URL.startswith("sqlite") else {}
engine = create_engine(DATABASE_URL, connect_args=connect_args)
SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False)
Base = declarative_base()

def _id(): return str(uuid.uuid4())
def _now(): return datetime.now(timezone.utc)

class User(Base):
    __tablename__ = "users"
    id = Column(String, primary_key=True, default=_id)
    username = Column(String, unique=True, index=True, nullable=False)
    password_hash = Column(String, nullable=False)
    role = Column(String, nullable=False, default="viewer")  # owner | admin | viewer
    mfa_secret = Column(String, nullable=True)
    mfa_enabled = Column(Boolean, default=False)
    created_at = Column(DateTime(timezone=True), default=_now)

class Device(Base):
    __tablename__ = "devices"
    id = Column(String, primary_key=True, default=_id)
    name = Column(String, nullable=False)
    hostname = Column(String, default="")
    os = Column(String, default="unknown")  # windows|macos|linux|android|ios|unknown
    platform_info = Column(Text, default="{}")
    token_hash = Column(String, nullable=False)
    revoked = Column(Boolean, default=False)
    last_seen = Column(DateTime(timezone=True), nullable=True)
    last_metrics = Column(Text, default="{}")
    created_at = Column(DateTime(timezone=True), default=_now)

class EnrollmentToken(Base):
    __tablename__ = "enrollment_tokens"
    id = Column(String, primary_key=True, default=_id)
    token_hash = Column(String, unique=True, index=True, nullable=False)
    created_by = Column(String, nullable=False)
    expires_at = Column(DateTime(timezone=True), nullable=False)
    used = Column(Boolean, default=False)
    created_at = Column(DateTime(timezone=True), default=_now)

class Task(Base):
    __tablename__ = "tasks"
    id = Column(String, primary_key=True, default=_id)
    device_id = Column(String, ForeignKey("devices.id"), index=True, nullable=False)
    command = Column(String, nullable=False)
    params = Column(Text, default="{}")
    status = Column(String, default="queued")  # queued|sent|completed|failed|rejected
    result = Column(Text, default="{}")
    requested_by = Column(String, nullable=False)
    created_at = Column(DateTime(timezone=True), default=_now)
    completed_at = Column(DateTime(timezone=True), nullable=True)

class AuditLog(Base):
    __tablename__ = "audit_logs"
    id = Column(Integer, primary_key=True, autoincrement=True)
    actor = Column(String, nullable=False)
    action = Column(String, nullable=False)
    target = Column(String, default="")
    detail = Column(Text, default="")
    created_at = Column(DateTime(timezone=True), default=_now)

def init_db():
    Base.metadata.create_all(bind=engine)

def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
