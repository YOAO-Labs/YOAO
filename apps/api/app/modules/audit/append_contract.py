"""Shared JSON value type alias for remaining Audit contracts."""

from __future__ import annotations

from typing import Union

from pydantic import StrictBool, StrictFloat, StrictInt, StrictStr
from typing_extensions import TypeAliasType

JSONValue = TypeAliasType(
    "JSONValue",
    Union[
        None,
        StrictBool,
        StrictInt,
        StrictFloat,
        StrictStr,
        list["JSONValue"],
        dict[StrictStr, "JSONValue"],
    ],
)
