"""Compatibility alias for ``yoao_training_contract.initialization``."""

import importlib as _importlib
import sys as _sys

_sys.modules[__name__] = _importlib.import_module(
    "yoao_training_contract.initialization"
)
