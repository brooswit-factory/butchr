bump: patch

### Fixed
- A worker whose own lifecycle keeps claiming a pane that fresh Herdr snapshots no longer corroborate is now automatically cleaned up, confirmed across two consecutive successful snapshots spanning 60s, even while admission is fenced for an unrelated reason — previously nothing could stop such a worker short of a full daemon restart. Conditions that are not proof of a dead pane (no pane_id yet, launch_pending, a failed/thrown snapshot, or a duplicate-continuation mismatch) are never treated as cleanup candidates, and a failed snapshot resets any in-progress confirmation rather than letting a later success silently complete it.
