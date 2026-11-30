from datetime import date, datetime, time
from typing import Literal, Optional
from uuid import UUID

from sqlalchemy import Boolean, CheckConstraint, Column, DateTime, Index, String, UniqueConstraint
from sqlmodel import Field, SQLModel


class AnonymousUserPresence(SQLModel, table=True):
    __tablename__ = "anonymous_user_presence"
    __table_args__ = (Index("ix_anonymous_user_presence_last_seen_at", "last_seen_at"),)

    user_id: UUID = Field(primary_key=True)
    first_seen_at: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    last_seen_at: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    last_cat_seen_at: Optional[datetime] = Field(default=None, sa_column=Column(DateTime(timezone=True), nullable=True))
    last_direct_seen_at: Optional[datetime] = Field(
        default=None, sa_column=Column(DateTime(timezone=True), nullable=True)
    )
    latest_ui_version: str = Field(max_length=64, sa_type=String(64))
    latest_catserver_version: str = Field(max_length=64, sa_type=String(64))
    latest_client_type: str = Field(max_length=16, sa_type=String(16))
    latest_browser_type: str = Field(max_length=16, sa_type=String(16))


class AnonymousUserDay(SQLModel, table=True):
    __tablename__ = "anonymous_user_day"
    __table_args__ = (Index("ix_anonymous_user_day_day", "day"),)

    day: date = Field(primary_key=True)
    user_id: UUID = Field(primary_key=True)
    first_seen_at: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    last_seen_at: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    used_cat: bool = Field(sa_column=Column(Boolean(), nullable=False))
    used_direct: bool = Field(sa_column=Column(Boolean(), nullable=False))
    ui_version: str = Field(max_length=64, sa_type=String(64))
    catserver_version: str = Field(max_length=64, sa_type=String(64))
    client_type: str = Field(max_length=16, sa_type=String(16))
    browser_type: str = Field(max_length=16, sa_type=String(16))


class GeoCache(SQLModel, table=True):
    __tablename__ = "geo_cache"
    callsign: str = Field(primary_key=True)
    locator: str
    lat: str
    lon: str
    dxcc_code: int
    continent: str
    date: date
    time: time
    date_time: datetime


class PropagationMeasurement(SQLModel, table=True):
    __tablename__ = "propagation_measurements"
    __table_args__ = (
        UniqueConstraint("metric", "timestamp", name="uc_propagation_measurements_metric_timestamp"),
        Index("ix_propagation_measurements_timestamp", "timestamp"),
    )

    id: Optional[int] = Field(default=None, primary_key=True)
    metric: str
    timestamp: int
    value: float
    collected_at: datetime


class SpotCoverageSample(SQLModel, table=True):
    __tablename__ = "spot_coverage_samples"
    __table_args__ = (
        CheckConstraint("length(service) BETWEEN 1 AND 64", name="ck_spot_coverage_samples_service"),
        CheckConstraint("direction IN ('holy_only', 'service_only')", name="ck_spot_coverage_samples_direction"),
        UniqueConstraint(
            "service", "direction", "identity_digest", "window_started_at", name="uc_spot_coverage_samples"
        ),
        Index("ix_spot_coverage_samples_latest", "service", "direction", "finalized_at"),
    )

    id: Optional[int] = Field(default=None, primary_key=True)
    service: str = Field(min_length=1, max_length=64)
    direction: Literal["holy_only", "service_only"] = Field(max_length=12, sa_type=String(12))
    finalized_at: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    window_started_at: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    spot_time: time
    observed_at: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    spotter_callsign: str
    dx_callsign: str
    frequency: str
    comment: str
    identity_digest: str
    # Why the pipeline missed a service_only spot. Holy_only samples and older rows have none.
    cause: Optional[str] = Field(default=None, max_length=32, sa_type=String(32))


class HolySpot(SQLModel, table=True):
    __tablename__ = "holy_spots2"
    __table_args__ = (
        UniqueConstraint("time", "spotter_callsign", "dx_callsign", name="uc_holy_spots2"),
        Index("ix_holy_spots2_dx_callsign_timestamp", "dx_callsign", "timestamp"),
    )

    id: Optional[int] = Field(default=None, primary_key=True)
    cluster: str
    time: time
    timestamp: int = Field(index=True)
    frequency: str
    band: str
    mode: str
    mode_selection: str
    spotter_callsign: str
    spotter_locator: str
    spotter_locator_source: str
    spotter_lat: str
    spotter_lon: str
    spotter_dxcc_code: int
    spotter_continent: str
    spotter_state: str
    spotter_cq_zone: Optional[int] = None
    spotter_itu_zone: Optional[int] = None
    dx_callsign: str
    dx_locator: str
    dx_locator_source: str
    dx_lat: str
    dx_lon: str
    dx_dxcc_code: int
    dx_continent: str
    dx_state: str
    dx_cq_zone: Optional[int] = None
    dx_itu_zone: Optional[int] = None
    dx_lotw_status: Optional[str] = None
    pota_reference: Optional[str] = None
    pota_name: Optional[str] = None
    pota_description: Optional[str] = None
    sota_points: Optional[int] = None
    comment: str
    is_dxpedition: int


class SpotsWithIssues(SQLModel, table=True):
    __tablename__ = "spots_with_issues2"
    __table_args__ = (UniqueConstraint("time", "spotter_callsign", "dx_callsign", name="uc_spots_with_issues2"),)

    id: Optional[int] = Field(default=None, primary_key=True)
    cluster: str
    time: time
    timestamp: int
    frequency: str
    band: str
    mode: str
    mode_selection: str
    spotter_callsign: str
    spotter_locator: str
    spotter_locator_source: str
    spotter_lat: str
    spotter_lon: str
    spotter_dxcc_code: Optional[int] = None
    spotter_continent: str
    spotter_state: str
    spotter_cq_zone: Optional[int] = None
    spotter_itu_zone: Optional[int] = None
    dx_callsign: str
    dx_locator: str
    dx_locator_source: str
    dx_lat: str
    dx_lon: str
    dx_dxcc_code: Optional[int] = None
    dx_continent: str
    dx_state: str
    dx_cq_zone: Optional[int] = None
    dx_itu_zone: Optional[int] = None
    comment: str
    issues: str
    is_dxpedition: int
