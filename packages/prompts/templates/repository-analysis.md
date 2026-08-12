Use RepoBridge to analyse the current repository.

First inspect the repository structure.

Then inspect the actual implementation of the relevant modules.
Do not infer behaviour from filenames alone.

Analyse:

- frontend architecture
- backend architecture
- database architecture
- authentication
- authorization / RBAC
- API architecture
- state management
- shared components
- configuration
- error handling
- logging
- testing
- deployment

Identify:

- high coupling
- duplicated implementations
- oversized files
- unclear responsibility boundaries
- legacy code
- inconsistent patterns
- unsafe patterns
- performance bottlenecks
- missing abstractions

For every important finding provide:

- file path
- relevant line range
- observed behaviour
- why it is a problem
- recommended direction

Clearly distinguish observed facts from assumptions.

Finish with a prioritised architecture summary.
