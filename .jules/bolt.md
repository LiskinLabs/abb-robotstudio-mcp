## 2024-08-07 - RegExp Compilation Overhead in RWS Client
**Learning:** The `rws-client.ts` heavily relies on XML extraction via `RegExp` for every API response, creating new `RegExp` objects continuously. Because some endpoints (like `rws_get_position`) extract 10+ fields, regex recompilation was a measurable bottleneck.
**Action:** When extracting data using dynamic regexes in tight loops or frequent API calls, always use a `Map` to cache the compiled `RegExp` objects. For global regexes (`/g`), remember to reset `lastIndex = 0` before reusing them to avoid stateful matching bugs.
