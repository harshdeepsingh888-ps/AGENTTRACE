# DBMS: Keyset vs OFFSET pagination

Two ways to fetch "page N" of a sorted result.

## OFFSET pagination

```sql
SELECT id, title FROM posts ORDER BY created_at DESC, id DESC
LIMIT 20 OFFSET 40;  -- page 3
```

- Simple, and can jump straight to any page number.
- The database still reads and throws away the first OFFSET rows, so page
  5000 costs as much as reading 100,000 rows: it gets slower the deeper you go.
- Unstable under writes: a row inserted at the top while you read shifts
  every later page by one, so you see a row twice or miss one.

## Keyset (cursor) pagination

```sql
SELECT id, title, created_at FROM posts
WHERE (created_at, id) < ($last_created_at, $last_id)
ORDER BY created_at DESC, id DESC
LIMIT 20;
```

- The client sends the sort key of the last row it saw (the cursor); the
  query seeks straight to it with an index on (created_at, id).
- Every page costs the same, however deep.
- Stable under inserts and deletes: no duplicates, no gaps.
- Cannot jump to an arbitrary page number; only next (and previous, with
  the comparison flipped).

## Rules of thumb

- The sort must be on a unique key, or include a tie-breaker such as the
  primary key: (created_at, id), never created_at alone.
- Use keyset for feeds, infinite scroll and APIs; OFFSET is fine for small
  admin tables where page numbers matter.
