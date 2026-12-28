"""Private shared server primitives across YOAO backend services."""

from .pg_role_guard import FunctionRoleUnavailable, verify_function_only_role

__all__ = [
    "FunctionRoleUnavailable",
    "verify_function_only_role",
]
