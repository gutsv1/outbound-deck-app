"""Shared pytest setup for scripts/customizer.

The older fixtures use 1-hash DNC lists; the production floor (czresult.DNC_MIN = 1000)
is lowered for them. Tests of the floor itself (test_czh_hardening.py) set it back.
"""
import pytest

import czresult


@pytest.fixture(autouse=True)
def _small_dnc_floor(monkeypatch):
    monkeypatch.setattr(czresult, 'DNC_MIN', 1)
