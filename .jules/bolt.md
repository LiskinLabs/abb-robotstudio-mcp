## 2025-05-18 - Replacing Array.some and Array.filter with regex matching in validation loop
**Learning:** Using multiple `Array.some` and `Array.filter` calls with regular expressions at the end of a loop to evaluate 50k+ lines of RAPID code blocked the main thread significantly.
**Action:** By tracking variables inline during an existing pass/loop and avoiding redundant `O(N)` loop executions, the performance improved by roughly 18%.
