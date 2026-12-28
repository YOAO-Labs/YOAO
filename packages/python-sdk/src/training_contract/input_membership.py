"""Compatibility alias for ``yoao_training_contract.input_membership``."""

import importlib as _importlib
import sys as _sys

_sys.modules[__name__] = _importlib.import_module(
    "yoao_training_contract.input_membership"
)
