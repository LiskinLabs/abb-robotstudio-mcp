## 2023-10-25 - Redundant regex passes folded into tokenization loop
**Learning:** Performing multiple iterations over large strings or arrays (`.some`, `.filter`) with regular expressions to calculate independent properties (like counting occurrences) is a noticeable bottleneck.
**Action:** When a main parsing or tokenization loop exists, fold the calculation of these auxiliary properties (like module, proc, and func counts) directly into the main loop to achieve O(n) instead of O(k*n) performance.
