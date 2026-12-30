"""Compatibility exports for shared preannotation pipeline validation."""

from yoao.contracts.inference.pipeline import (
    PipelineValidationError,
    validate_saved_pipeline,
)

__all__ = ["PipelineValidationError", "validate_saved_pipeline"]
