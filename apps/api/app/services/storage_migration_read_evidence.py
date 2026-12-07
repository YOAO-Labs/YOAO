"""Project current full-verified copy rows into immutable physical read routes."""

import hashlib

from app.services import storage_migration_copy as core

SCHEMA = "aap.storage-migration-read-mapping/v1"


def mapping_digest(entries):
    """Hash framed canonical entries without treating a whole map as one record."""
    checksum = hashlib.sha256()
    for entry in sorted(entries, key=lambda value: value["source_object_id"]):
        checksum.update(core.canonical(entry))
    return checksum.hexdigest()
