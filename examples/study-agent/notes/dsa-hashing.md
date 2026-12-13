# DSA: Hashing

A hash table stores key-value pairs in an array of buckets. A hash function
maps each key to a bucket index, giving O(1) average insert, lookup and
delete.

## A good hash function

- Deterministic: the same key always gives the same index.
- Spreads keys uniformly over the buckets.
- Cheap to compute.
- Example for integers: h(k) = k mod m, with m a prime not close to a power
  of two.

## Collisions

Two keys can land in the same bucket. Two classic fixes:

- **Separate chaining**: each bucket holds a linked list (or small tree)
  of entries. Simple; degrades gracefully.
- **Open addressing**: on a collision, probe for another free slot.
  - Linear probing: try i+1, i+2, ... (fast, but forms clusters).
  - Quadratic probing: try i+1, i+4, i+9, ...
  - Double hashing: step by a second hash h2(k).
  - Deletion needs tombstones, or later lookups stop too early.

## Load factor

alpha = n / m (entries / buckets). Chaining stays fast around alpha <= 1;
open addressing needs alpha well below 1 (often <= 0.7). When the load
factor passes the threshold, allocate a bigger table (typically 2x) and
rehash every key: O(n) once, amortized O(1) per insert.

## Exam traps

- Worst case is O(n): every key in one bucket (a bad hash, or an attacker
  choosing keys).
- Hash tables do not keep keys in order; use a balanced tree for range
  queries.
