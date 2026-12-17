from __future__ import annotations

from pathlib import Path

from app.assembly import list_compose_overlays

ROOT = Path(__file__).resolve().parents[3]
EXPECTED_ROOT_COMPOSE_FILES = {
    "docker-compose.yml",
    "docker-compose.prod.yml",
    "docker-compose.lan-prod.yml",
}


def test_registered_compose_overlays_exist_and_match_repo_layout() -> None:
    overlays = list_compose_overlays()
    declared = {overlay.file for overlay in overlays}

    for overlay in overlays:
        path = ROOT / overlay.file
        assert path.is_file(), f"Declared Compose overlay is missing: {overlay.file}"
        if overlay.tier == "base":
            assert overlay.file in EXPECTED_ROOT_COMPOSE_FILES
        else:
            assert overlay.file.startswith("infra/compose/docker-compose.")

    root_files = {p.name for p in ROOT.glob("docker-compose*.yml")}
    assert root_files == EXPECTED_ROOT_COMPOSE_FILES

    overlay_files = {
        str(p.relative_to(ROOT))
        for p in (ROOT / "infra" / "compose").glob("docker-compose*.yml")
    }
    assert declared == root_files | overlay_files
