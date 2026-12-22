# Application checks for [issue #32](https://github.com/Yojik1-cpu/DigitalLibrary-2.0/issues/32)

The run used main at `84215d8` plus the new indexing failure test, Node.js
24.22.3, Chrome and an isolated PostgreSQL 16 instance with pgvector.
Both type checks and both builds passed. Vitest passed 1 test and the Node
test runner passed 130, with no failures or skips.

## Start a local instance

Use PowerShell at the repository root with Node.js 22+ and Docker Desktop.
These commands use the default Compose ports. Use disposable databases for
the walkthrough because it creates and deletes a book.

```powershell
npm.cmd ci
npm.cmd --prefix web/reader ci
npm.cmd --prefix web/reader run build
npm.cmd run typecheck
npm.cmd run frontend:typecheck
npm.cmd run build
docker compose up -d --wait postgres postgres-test
$env:DATABASE_URL = "postgres://digital_library:digital_library@127.0.0.1:5432/digital_library"
$env:TEST_DATABASE_URL = "postgres://digital_library:digital_library@127.0.0.1:5433/digital_library_test"
$env:SESSION_SECRET = node -p "require('node:crypto').randomBytes(32).toString('hex')"
$env:PORT = "3100"
npm.cmd run migrate
npm.cmd test
```

Keep the two URLs distinct. Without `TEST_DATABASE_URL` the database checks
can be skipped. The suite creates and drops its own databases.

**First login.** Readers can use `/register` after the server starts.
For a walkthrough with both roles, run this once against the local demo database. Save the two generated
passwords privately. Repeating the command leaves existing accounts unchanged.

```powershell
@'
import { Pool } from "pg";
import { randomBytes } from "node:crypto";
import { hashPassword } from "./dist/src/auth.js";
const db = new Pool({ connectionString: process.env.DATABASE_URL });
try {
  for (const role of ["reader", "librarian"]) {
    const login = "qa-" + role;
    const password = randomBytes(16).toString("hex");
    const result = await db.query(
      "INSERT INTO users(login,password_hash,role) VALUES($1,$2,$3) ON CONFLICT(login) DO NOTHING",
      [login, await hashPassword(password), role]
    );
    console.log(login, result.rowCount ? password : "already exists");
  }
} finally { await db.end(); }
'@ | node --input-type=module
```

Run `npm.cmd start` in the same terminal. Check
[health](http://127.0.0.1:3100/health) and open
[login](http://127.0.0.1:3100/login) in separate browser profiles for
`qa-reader` and `qa-librarian`. Stop the app with Ctrl+C. If you started
both database services for this run, use `docker compose stop postgres postgres-test`.

## Browser walkthrough and results

Generate the same sample FB2 from the repository fixture:

```powershell
node --import tsx --input-type=module -e "import {sampleFb2} from './test/fixtures/fb2-builder.ts'; import {writeFileSync} from 'node:fs'; writeFileSync('dist/qa32.fb2', sampleFb2())"
```

| Action | Observed result in Chrome |
| --- | --- |
| Librarian uploads the FB2 at `/manage-books/upload`. | The preview shows *Letter*. No book exists in the database until explicit save. |
| Save and edit the title to *Letter 32*. Search the contents for `Look here` as a reader. | The catalog returns the book. Its card shows the edited title. |
| Use the card to create the first group, *QA32*. | The group appears under My Groups and contains the book. |
| Search the contents for `sea` with semantic search enabled on the controlled test setup below. | The additional result opens a card. “Перейти к фрагменту” opens the matching section in the reader. |
| Open the reader with the text index marked failed. Add a personal bookmark and follow it from “Мои закладки” → “Общие закладки”. | The text is readable, the bookmark is saved and its link opens the reader. |
| Reader requests *Letter 32*. Librarian accepts the request, selects the book from autocomplete and sends its link. | The reader sees “Выполнена” after refreshing the request history. |
| Librarian deletes the book from the catalog and confirms. | The database contains no books and the former card URL returns HTTP 404. |

EPUB import, invalid files, permissions and deletion of related records were
also covered by the automated suite. No application failures were reproduced
in the scenarios above.

## Search coverage and limitations

The browser check used a test server with the repository's embedding adapter,
two-dimensional vectors and a controlled text index. The test query `sea`
and the indexed passage both used `[1, 3]`. This verifies the result list and
navigation. Ollama was unavailable locally, so live ranking quality remains
unverified. A default server without an embedding profile serves word search
only. To configure a local model before starting the server, set
`OLLAMA_URL`, `OLLAMA_MODEL`, `EMBED_MODEL_REVISION` and `EMBED_DIMENSIONS`
to match the running model and wait for indexing.

Repeat the controlled checks without installing a model:

```powershell
node --import tsx --test test/search-flow.test.ts test/search-jobs.test.ts
```

The regression test in `test/search-jobs.test.ts` makes the batch adapter
time out three times and advances the retry schedule in the test database.
It checks that the text index reaches `failed`, word search still finds
*Kolobok* by `bun`, the reader reports semantic search as unavailable and
both sections return their original text.
