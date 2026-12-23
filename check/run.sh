set -uo pipefail
node --test --test-concurrency=1 --test-reporter=spec test/web2-first-song.test.ts
