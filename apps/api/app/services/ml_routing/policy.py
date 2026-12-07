"""ADR-0050 §10.1 / §B.4 · smooth weighted round robin (SWRR) selection.

The only production routing policy (ADR-0050 D10). The pure function
is testable without Redis. The Redis acquire Lua mirrors this algorithm atomically
(see ``ledger.py``). Both must stay in lockstep — golden fixtures (§C.2) verify the
weight distribution and tie-break.

Algorithm (classic nginx SWRR):
1. For each eligible member: ``current_weight += configured_weight``.
2. Select the member with the largest ``current_weight``; ties broken by stable
   instance UUID (lexicographic) so the pick is deterministic across processes.
3. Selected member: ``current_weight -= total_eligible_weight``.
4. Members at max concurrency are excluded BEFORE weight advancement (they don't
   accrue weight while saturated — §10.1).
5. On membership/weight generation change, ``current_weight`` is reset for the new
   member set (the acquire Lua handles this via the generation check).
"""

from __future__ import annotations

from dataclasses import dataclass, field


@dataclass
class SWRRState:
    """Per-pool SWRR state (mirrors the Redis ``pool:state`` hash ``current_weight`` map).

    ``current_weights`` maps instance UUID hex → running weight. Reset when the
    eligible member set changes (generation bump).
    """

    current_weights: dict[str, int] = field(default_factory=dict)
    generation: int = 1
