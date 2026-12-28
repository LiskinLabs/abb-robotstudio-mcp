## 2025-05-18 - String Matching over Splitting
**Learning:** For a hot tokenization loop over many lines of text, using `string.match(precompiled_regex)` to extract non-delimiter tokens is measurably faster and more memory-efficient than `string.split(inline_regex).filter(Boolean)`, as it avoids both per-loop regex object instantiation and the creation of intermediate arrays and empty string elements.
**Action:** When parsing lines in tight loops, look for opportunities to replace `split.filter` chains with precompiled `match` patterns.
