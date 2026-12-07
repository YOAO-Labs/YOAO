"""Compatibility imports for the Identity-owned password policy."""

from app.modules.identity.password_policy import MIN_LENGTH as MIN_LENGTH
from app.modules.identity.password_policy import (
    validate_password_strength as validate_password_strength,
)
