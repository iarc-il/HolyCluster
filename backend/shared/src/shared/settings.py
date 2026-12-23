from pathlib import Path
from typing import Annotated, Literal

from pydantic import Field, computed_field, field_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

FeedName = Literal["dxsummit", "dxheat", "dxwatch", "dxdata", "hamqth", "dxscape", "pota", "sota", "wwff"]


class PostgresSettings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
    )

    postgres_user: str = Field(..., description="PostgreSQL username")
    postgres_password: str = Field(..., description="PostgreSQL password")
    postgres_db_name: str = Field(default="holy_cluster", description="PostgreSQL database name")

    postgres_host: str = Field(..., description="PostgreSQL host in Docker environment")
    postgres_port: str = Field(..., description="PostgreSQL port in Docker environment")
    postgres_host_local: str = Field(..., description="PostgreSQL host in local environment")
    postgres_port_local: str = Field(..., description="PostgreSQL port in local environment")

    @property
    def _in_docker(self) -> bool:
        return Path("/.dockerenv").exists()

    @computed_field
    @property
    def postgres_effective_host(self) -> str:
        return self.postgres_host if self._in_docker else self.postgres_host_local

    @computed_field
    @property
    def postgres_effective_port(self) -> str:
        return self.postgres_port if self._in_docker else self.postgres_port_local

    @computed_field
    @property
    def general_db_url(self) -> str:
        return f"postgresql+asyncpg://{self.postgres_user}:{self.postgres_password}@{self.postgres_effective_host}:{self.postgres_effective_port}"

    @computed_field
    @property
    def db_url(self) -> str:
        return f"{self.general_db_url}/{self.postgres_db_name}"


class ValkeySettings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
    )

    valkey_db: str = Field(default="0", description="Valkey database number")
    valkey_geo_expiration: int = Field(default=3600, description="Valkey geo data expiration time in seconds")

    valkey_host: str = Field(..., description="Valkey host in Docker environment")
    valkey_port: int = Field(..., description="Valkey port in Docker environment")
    valkey_host_local: str = Field(..., description="Valkey host in local environment")
    valkey_port_local: int = Field(..., description="Valkey port in local environment")

    @property
    def _in_docker(self) -> bool:
        return Path("/.dockerenv").exists()

    @computed_field
    @property
    def valkey_effective_host(self) -> str:
        return self.valkey_host if self._in_docker else self.valkey_host_local

    @computed_field
    @property
    def valkey_effective_port(self) -> int:
        return self.valkey_port if self._in_docker else self.valkey_port_local


class LogSettings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
    )

    log_dir: str = Field(default="/var/log/holy", description="Root directory for all log files")
    log_max_bytes: int = Field(default=512 * 1024 * 1024, description="Maximum size of each service's log tree")


class SentrySettings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
    )

    sentry_dsn: str | None = Field(default=None, description="Sentry DSN")
    sentry_environment: Literal["dev", "prod"] = Field(description="Sentry environment")
    sentry_release: str = Field(min_length=1, description="Sentry release")


class FeedSettings(BaseSettings):
    """The off switch for feeds. The collector and the coverage comparator share it."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
    )

    disabled_feeds: Annotated[frozenset[FeedName], NoDecode] = Field(
        default=frozenset(), description="Comma-separated feeds that must not send requests"
    )

    @field_validator("disabled_feeds", mode="before")
    @classmethod
    def split_names(cls, value: object) -> object:
        if isinstance(value, str):
            return [name.strip().lower() for name in value.split(",") if name.strip()]
        return value


class QrzSettings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
    )

    qrz_user: str = Field(..., description="QRZ.com username")
    qrz_password: str = Field(..., description="QRZ.com password")
    qrz_api_key: str = Field(..., description="QRZ.com API key")
    qrz_session_key_refresh: int = Field(default=3600, description="QRZ session key refresh interval in seconds")
