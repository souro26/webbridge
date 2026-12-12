# ADR-002: Why Local-First SQLite with Drizzle ORM

## Status
Accepted

## Context
WebBridge stores personal writing preferences, before/after style examples, and professional background. Users need full ownership, inspectability, and zero cloud dependencies in v0.1.

## Decision
Use local SQLite (`better-sqlite3` in WAL mode) with Drizzle ORM (`packages/memory-core`), queried via structured SQL filters rather than a vector database.

## Consequences
- **Positive:** Zero external infrastructure, single-file portability (`~/.webbridge/webbridge.sqlite`), fast local reads, and full SQL inspectability.
- **Positive:** Drizzle ORM provides type-safe queries and reproducible schema migrations.
- **Negative / Trade-off:** Semantic similarity search is not available in v0.1; retrieval relies on categories and keyword matching until a future version justifies embeddings.
