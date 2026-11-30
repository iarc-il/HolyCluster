"""Add the cause of each missed spot sample.

Revision ID: b190b6b1efb4
Revises: 8c8575c58b58
"""

from alembic import op
import sqlalchemy as sa

revision = "b190b6b1efb4"
down_revision = "8c8575c58b58"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("spot_coverage_samples", sa.Column("cause", sa.String(length=32), nullable=True))


def downgrade() -> None:
    op.drop_column("spot_coverage_samples", "cause")
