"""UV analyse stability tests (step 6.5c-3c, C4).

The overlap ratio used to depend on the rasterisation grid: a fixed
``max_cells`` budget triggered the early return on the 1024² grid and inflated
Spider-Man to 10.1 while the same model read 6.32 on 256²/512². Rasterising the
x-span of each row and scaling the budget with the grid makes the number
grid-independent, so the ADR table can quote one value per model and the
``symmetric``/``strong`` thresholds (2.0 / 5.0) keep their meaning.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from processing.uvanalysis import (
    _level,
    _rasterised_coverage,
    _sample_allowances,
    analyse_glb,
)

Triangle = tuple[tuple[float, float], tuple[float, float], tuple[float, float]]


def _ratio(
    triangles: list[Triangle], grid: int, max_cells: int = 0
) -> float:
    area = sum(
        abs(0.5 * ((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])))
        for a, b, c in triangles
    )
    budget = max_cells if max_cells > 0 else max(2_000_000, grid * grid * 4)
    coverage = _rasterised_coverage(triangles, grid=grid, max_cells=budget)
    assert coverage > 0
    return area / coverage


QUAD: list[Triangle] = [
    ((0.1, 0.1), (0.4, 0.1), (0.4, 0.4)),
    ((0.1, 0.1), (0.4, 0.4), (0.1, 0.4)),
]


def test_single_island_ratio_is_one_on_every_grid() -> None:
    ratios = [_ratio(QUAD, grid) for grid in (128, 256, 512, 1024)]
    # Cell-centre sampling is within a percent or two of the exact area.
    for ratio in ratios:
        assert ratio == pytest.approx(1.0, abs=0.05), ratios


def test_duplicated_island_reads_two_on_every_grid() -> None:
    # A mirrored/overlapping unwrap: the same texels are painted twice.
    doubled = QUAD + QUAD
    ratios = [_ratio(doubled, grid) for grid in (128, 256, 512, 1024)]
    for ratio in ratios:
        assert ratio == pytest.approx(2.0, abs=0.05), ratios


def test_thin_triangle_does_not_burn_the_budget() -> None:
    # A long thin triangle used to scan its whole bounding box, which is what
    # exhausted the fixed budget on the 1024 grid.
    thin: list[Triangle] = [((0.001, 0.001), (0.999, 0.002), (0.999, 0.004))]
    ratio = _ratio(thin, 1024)
    assert 0.9 < ratio < 1.1


def test_budget_is_a_safety_net_not_a_silent_distortion() -> None:
    # With a tiny budget the function returns instead of looping; the caller
    # then reads a biased ratio, which is documented as the hostile-input path.
    covered = _rasterised_coverage(QUAD, grid=256, max_cells=10)
    assert 0 < covered <= 1


def test_levels_are_unchanged() -> None:
    assert _level(1.26, 2.0, 5.0) == "none"
    assert _level(2.0, 2.0, 5.0) == "symmetric"
    assert _level(5.0, 2.0, 5.0) == "strong"


# ---------------------------------------------------------------------------
# Measurement budget (step 6.5e, ADR 0010 поправка 6.5e)
# ---------------------------------------------------------------------------


def test_a_model_that_fits_the_budget_is_measured_in_full() -> None:
    assert _sample_allowances([50_840, 30_000, 200], 300_000) == [50_840, 30_000, 200]


def test_over_budget_is_split_in_proportion_to_the_triangles() -> None:
    allowances = _sample_allowances([100_000, 50_000, 50_000], 100_000)
    assert allowances == [50_000, 25_000, 25_000]
    assert sum(allowances) <= 100_000


def test_a_tiny_primitive_still_gets_one_triangle_and_empty_ones_none() -> None:
    allowances = _sample_allowances([1_000_000, 3, 0], 1000)
    assert allowances[0] >= 998  # rounding may give it the whole budget back
    assert allowances[1] == 1
    assert allowances[2] == 0


FIXTURES = Path(__file__).resolve().parents[3] / ".tmp" / "fixtures"


@pytest.mark.skipif(
    not (FIXTURES / "spiderman.glb").is_file(), reason="fixture not available"
)
def test_spiderman_overlap_is_exact_with_the_default_budget() -> None:
    """The default budget must cover a 195k-triangle model, or the ratio lies low.

    Measured (ADR 0010, поправка 6.5e): the whole model reads 5.615 on 1024² and
    5.493 on 512²; a 20 000-triangle cap read 2.487 (-56 %) because the covered
    cells shrink much slower than the summed area. Thresholds are unchanged, so
    the level is ``strong`` — the interface text is deliberately soft for both
    levels.
    """
    exact = analyse_glb(FIXTURES / "spiderman.glb", grid=512)
    assert exact.sampled_triangles == exact.triangle_count == 195_498
    assert exact.overlap_ratio == pytest.approx(5.49, abs=0.05)
    assert exact.level == "strong"

    sampled = analyse_glb(FIXTURES / "spiderman.glb", grid=512, max_triangles=20_000)
    assert sampled.sampled_triangles == 20_000
    assert sampled.overlap_ratio < exact.overlap_ratio / 2
