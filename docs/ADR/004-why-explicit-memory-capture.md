# ADR-004: Why Explicit Memory Capture & Approval

## Status
Accepted

## Context
Automatically scraping every AI conversation or webpage risks storing sensitive credentials, private PII, or inaccurate one-off instructions.

## Decision
Capture learning primarily from explicit user-submitted edits (`save_user_feedback`) and stage any derived preferences as `approvalStatus: 'pending'` until the user approves them via `update_memory` or the extension UI.

## Consequences
- **Positive:** High signal-to-noise ratio in stored preferences and strong privacy guarantees.
- **Positive:** Users can inspect, edit, approve, or reject every memory item.
- **Negative / Trade-off:** Requires an explicit feedback/approval step rather than fully passive background learning.
