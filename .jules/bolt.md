## 2024-08-10 - Avoiding Multiple O(N) Regex Scans
**Learning:** Combining multiple independent line-by-line regex passes (e.g. `lines.some()` and `lines.filter()`) into a single tokenization loop can yield ~15% performance improvement in rapid validation parsing without increasing code complexity.
**Action:** Always look for opportunities to merge post-processing loops into the primary tokenization or parsing loop, especially when regexes are involved.
