import pytest

import sdk_tracks as released


@pytest.mark.parametrize(
    ("candidate", "entered", "code", "failed"),
    [
        ("success", [], 1, "install"),
        ("success", ["dependencies"], 1, "dependencies"),
        ("success", ["dependencies", "startup"], 1, "startup"),
        ("success", ["dependencies", "startup", "contract"], 1, "contract"),
        ("failure", ["dependencies", "startup", "contract"], 0, None),
        ("skipped", ["dependencies", "startup", "contract"], 0, None),
    ],
)
def test_success_on_one_track_cannot_mask_the_other(
    tmp_path, candidate, entered, code, failed
):
    log = tmp_path / "phases"
    log.write_text("\n".join(entered))
    stages = released.phase_results(log, code)
    if failed:
        assert stages[failed] == "failure"
        assert all(
            stages[key] == "not_run" for key in released.PHASES[len(entered) + 1 :]
        )
    if failed == "startup":
        assert stages == {
            "install": "success",
            "dependencies": "success",
            "startup": "failure",
            "contract": "not_run",
        }
    status = (
        "success" if all(value == "success" for value in stages.values()) else "failure"
    )
    assert released.verdict(candidate, status, "2", "2") == 1


def test_partial_attempt_and_missing_results_are_not_success():
    assert released.verdict("success", "success", "1", "1") == 0
    assert released.verdict("success", "success", "1", "2") == 1
    assert released.verdict("success", "skipped", "1", "1") == 1
