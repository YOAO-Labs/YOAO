import asyncio
from logging.config import fileConfig

from sqlalchemy import pool, text
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import async_engine_from_config

from alembic import context

from app.assembly.builders import load_declared_orm_models
from app.db.base import Base
from app.db.native_schema import include_orm_schema_object
from app.config import settings

load_declared_orm_models()

config = context.config

if not config.get_main_option("sqlalchemy.url"):
    config.set_main_option("sqlalchemy.url", settings.effective_migration_database_url)

if config.config_file_name is not None:
    fileConfig(config.config_file_name, disable_existing_loggers=False)

target_metadata = Base.metadata


def run_migrations_offline() -> None:
    url = config.get_main_option("sqlalchemy.url")
    context.configure(
        url=url,
        target_metadata=target_metadata,
        include_object=include_orm_schema_object,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
    )
    with context.begin_transaction():
        context.run_migrations()


_ALEMBIC_LOCK_ID = 727274


def do_run_migrations(connection: Connection) -> None:
    connection.execute(
        text("SELECT pg_advisory_lock(:k)").bindparams(k=_ALEMBIC_LOCK_ID)
    )
    try:
        version_table, baseline_schema = connection.execute(
            text(
                "SELECT to_regclass('public.alembic_version'), "
                "to_regnamespace('yoao_notifications_v1')"
            )
        ).one()
        if version_table:
            revisions = connection.scalars(
                text("SELECT version_num FROM public.alembic_version")
            ).all()
            if len(revisions) > 1:
                raise RuntimeError(f"Multiple database revisions: {revisions!r}")
            if revisions and (
                not baseline_schema
                or not any(
                    item.revision == revisions[0]
                    for item in context.script.walk_revisions()
                )
            ):
                raise RuntimeError(
                    f"Database revision {revisions[0]!r} does not match the current "
                    "baseline. The old development chain also used 0001. "
                    "Back up the existing database and initialize an empty database. "
                    "Do not stamp."
                )
        context.configure(
            connection=connection,
            target_metadata=target_metadata,
            include_object=include_orm_schema_object,
        )
        with context.begin_transaction():
            context.run_migrations()
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.execute(
            text("SELECT pg_advisory_unlock(:k)").bindparams(k=_ALEMBIC_LOCK_ID)
        )
        connection.commit()


async def run_async_migrations() -> None:
    connectable = async_engine_from_config(
        config.get_section(config.config_ini_section, {}),
        prefix="sqlalchemy.",
        poolclass=pool.NullPool,
    )
    async with connectable.connect() as connection:
        await connection.run_sync(do_run_migrations)
    await connectable.dispose()


def run_migrations_online() -> None:
    asyncio.run(run_async_migrations())


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
