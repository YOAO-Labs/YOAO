"""Function-only PostgreSQL row sets for Labeling class usage."""

from __future__ import annotations

import logging


CLASS_QUERY_SCHEMA = "yoao_labeling_class_query_v1"
CLASS_QUERY_FUNCTIONS = {
    ("class_query_policy", ""),
    ("class_counts", "uuid"),
    ("attribute_rows", "uuid"),
}
_logger = logging.getLogger(__name__)
