## 2026-08-09 - RegExp vs Array Methods in Node.js
**Learning:** Using `.some()` and `.filter()` with uncompiled RegExp over large strings split into arrays in Node.js creates severe O(M*N) performance bottlenecks due to repeated iteration and RegExp compilation overhead.
**Action:** When validating syntax over arrays of lines, always merge boolean checks into existing single-pass O(N) loops. Pre-compiling the RegExp and using `.trimStart()` first significantly accelerates the check.
