"""Verify that the legacy ``training_contract`` alias resolves identically to ``yoao_training_contract``."""

from __future__ import annotations

import importlib

import pytest

import training_contract
import yoao_training_contract

SUBMODULES = (
    "assets",
    "budget",
    "dataset",
    "initialization",
    "input_membership",
    "lineage",
    "observability",
    "preview",
    "trainer_plugin",
    "validation",
)


def test_top_level_exports_match_canonical_package() -> None:
    assert set(training_contract.__all__) == set(yoao_training_contract.__all__)
    for symbol in yoao_training_contract.__all__:
        assert getattr(training_contract, symbol) is getattr(
            yoao_training_contract, symbol
        )


@pytest.mark.parametrize("submodule", SUBMODULES)
def test_submodule_alias_returns_identical_module_object(submodule: str) -> None:
    canonical = importlib.import_module(f"yoao_training_contract.{submodule}")
    legacy = importlib.import_module(f"training_contract.{submodule}")
    assert legacy is canonical
