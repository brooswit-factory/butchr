bump: patch

### Fixed
- `/health`'s `resourceLoops[]` now reports `fencedForMs`/`lastFencedAt` per resource type, so a loop that rule authority has fenced (discovery/admission skipped every tick) is distinguishable from one that is genuinely idle — previously both looked identical to a healthy, polling loop, which let DFO-78 (FACTORY-1052) sit silently unstaffed for hours after a review handback despite fresh poll/notify heartbeats throughout.
