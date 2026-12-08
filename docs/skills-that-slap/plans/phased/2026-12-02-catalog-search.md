# Поиск в каталоге и очередь эмбеддингов

Две фазы с отдельными проверяемыми результатами. Первая даёт рабочий поиск в каталоге и основу индекса фрагментов. Вторая даёт проверяемый контракт эмбеддера и очередь приложения.

## Фаза 1. Поиск по метаданным и индекс фрагментов

Начало от актуального main. Выход после тестов PostgreSQL и проверки поиска на странице каталога.

1. **D-38. Индекс фрагментов**

   Files: `db/007_search.sql`, `src/search/chunks.ts`, `src/search/index-book.ts`, `test/search-index.test.ts`, `test/migrations.test.ts`.

   Нарезка возвращает `{ startOffset, endOffset, text }`. Проверить, что `text === plainText.slice(startOffset, endOffset)` для кириллицы и emoji. Проверить перекрытие, повторную транзакцию подготовки, отсутствие векторов, FTS и каскад. В существующем тесте миграций добавить новый идентификатор.

2. **D-39. Разбор запроса**

   Files: `src/search/split-query.ts`, `test/search-split.test.ts`.

   `splitCatalogQuery(input, vocabulary)` возвращает фильтры с исходными значениями из словаря и остаток. Проверить смешанный запрос, совпадение целого слова, длиннейший вариант, одинаковые написания после нормализации и пустой ввод.

3. **D-40. Поиск в каталоге**

   Files: `src/search/catalog.ts`, `src/routes/catalog.ts`, `views/catalog.html`, `frontend/library.css`, `test/search-catalog.test.ts`.

   Существующий GET / рендерит и каталог, и выдачу. Проверить через `app.inject` пустой запрос без поиска в БД, фильтр автора, метаданные без фрагментов, экранирование причины, отсутствие дублей и обе сортировки. В браузере открыть каталог, выполнить поиск, сменить сортировку и открыть карточку из выдачи.

   Проверка фазы: `node --import tsx --test test/search-index.test.ts test/search-split.test.ts test/search-catalog.test.ts test/migrations.test.ts test/catalog.test.ts` с отдельной тестовой PostgreSQL и `npm run build`.

## Фаза 2. Контракт эмбеддера и очередь

Начало после проверок фазы 1. Выход после проверки настоящего worker, HTTP во время вычисления и остановки приложения.

4. **D-42. Контракт и заглушка**

   Files: `src/embedding/types.ts`, `src/embedding/stub.ts`, `test/embedder.test.ts`.

   Экспортировать `Embedder`, тип возможностей и результат с явным состоянием. Заглушка всегда возвращает `{ status: "unavailable" }`. Проверить размерность, конечность значений, ненулевую норму и детерминированный тестовый результат.

5. **D-43. Worker и ограниченная очередь**

   Files: `src/embedding/worker.ts`, `src/embedding/queue.ts`, `src/app.ts`, `test/embedding-worker.test.ts`, `test/fixtures/embedding-adapter.ts`.

   Fastify владеет очередью и закрывает её в `onClose`. Таймер активен с момента приёма работы. Проверить ожидающий запрос, зависание и замену потока, переполнение, падение, чтение HTTP и закрытие. Отдельно запустить собранный JavaScript с обычной заглушкой.

   Проверка фазы: `node --import tsx --test test/embedder.test.ts test/embedding-worker.test.ts`, `npm run build` и `npm test` с отдельной тестовой PostgreSQL.

После каждой фазы сверить `git status --short` и `git diff --name-only` со списками Files и этими двумя документами. Полный прогон выявляет регрессии в перечисленных изменениях.
