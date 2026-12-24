# Канал до clodik: план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** постоянный разговор с Claude в контейнере по ACP: задание, вопрос и ответ, реплика на ходу, продолжение после обрыва.

**Architecture:** `AcpConnection` говорит JSON-RPC с одним процессом. `ClodikChannel` держит одну сессию поверх сменяющихся процессов и хранит её состояние в папке исполнителя. Обёртка над `docker` даёт контейнеру имя и закрывает push. DSH этой части не нужен.

**Tech Stack:** Node.js 20+, ES-модули, `node --test`, без зависимостей.

**Spec:** `docs/superpowers/specs/2026-12-24-dsh-agent-design.md`, раздел «Канал до clodik».

## Global Constraints

- Меняется только репозиторий `dsh-agent`. `clodik` и `~/.claude/settings.json` не трогаем.
- Команда по умолчанию: `clodik --acp`, рабочая папка: проект.
- Папка исполнителя: `~/.dsh-agent/workers/<id>/`, права папки 700.
- После обрыва агент получает текст: «Связь прервалась, проверь состояние и продолжай.»
- Три неудачных подъёма подряд: ошибка наверх.
- Коммиты на русском, без Co-Authored-By.

## Review Focus

1. Процесс умер между репликами: следующая реплика поднимает его сама (задача 2).
2. Второй канал с тем же id: отказ, пока жив первый; брошенная блокировка мёртвого процесса не мешает (задача 2).
3. Агент ответил ошибкой, например «Authentication required»: ошибка сразу, без перезапусков (задача 2).
4. Канал сам перезапустился посреди ответа (упал DSH): незаконченная реплика продолжается, а не теряется (задача 2).
5. Русский текст, разрезанный между кусками вывода, не портится (задача 1).

---

### Task 1: соединение ACP

**Files:** Create `package.json`, `src/acp-connection.js`, `tests/fake-agent.js`, `tests/acp-connection.test.js`

**Interfaces, produces:**
- `new AcpConnection({command: string[], cwd, env, stderr: number|'ignore'})`, запускает процесс.
- `request(method, params): Promise<result>`; ошибка агента: `AcpError` с `code`; обрыв: `ConnectionLost`.
- `notify(method, params)`, `close(graceMs = 5000): Promise<void>` (закрыть stdin, затем SIGKILL).
- События: `notification (method, params)`, `closed ()`.
- `onRequest(method, params) → result`, поле; `undefined` даёт ответ -32601.

- [ ] Тесты на поддельном агенте: ответ на запрос; ошибка агента даёт `AcpError` с кодом -32000; смерть процесса отклоняет ожидающий запрос с `ConnectionLost`; запрос от агента получает ответ; кириллица, разрезанная посреди символа, приходит целой; несуществующая команда даёт `ConnectionLost`.
- [ ] Увидеть падение: `npm test`.
- [ ] Реализовать, увидеть зелёные тесты, коммит.

### Task 2: канал с одной сессией

**Files:** Create `src/clodik-channel.js`, `src/worker-dir.js`, `tests/clodik-channel.test.js`

**Interfaces, consumes:** `AcpConnection`, `AcpError`, `ConnectionLost`. **Produces:**
- `new ClodikChannel({id, cwd, root, command, env, restartDelayMs = 2000})`
- `ask(text): Promise<{text, stopReason}>`: одна реплика за раз, вторая во время первой: ошибка.
- `steer(text): Promise<void>`: метод `_session/steering`; без идущей реплики: ошибка.
- `resumePending(): Promise<{text, stopReason} | null>`: доводит реплику, прерванную смертью прошлого канала.
- `interrupt()`, `close()`, `lastActivityAt`.
- События: `update (update)`, `restart (attempt)`.
- `WorkerDir`: `state.json` (`sessionId`, `cwd`, `pendingTurn`) с записью через переименование, `log.jsonl`, `answer.md`, `stderr.log`, `lock` с pid.

- [ ] Тесты: id сессии сохранён до первой реплики; второй `ask` в той же сессии помнит первый; процесс убит посреди реплики, новый получает `session/resume` с тем же id и текст об обрыве, `ask` возвращает его ответ; четыре случая из Review Focus 1–4; реплика на ходу доходит; запрос прав получает `allow_once`; режим сессии ставится в `bypassPermissions`; три неудачи подряд дают ошибку; `interrupt` даёт `stopReason: cancelled`.
- [ ] Увидеть падение, реализовать, зелёные тесты, коммит.

### Task 3: обёртка над docker

**Files:** Create `bin/shim/docker`, `tests/docker-shim.test.js`; Modify `src/clodik-channel.js`

**Interfaces, produces:** при `DSH_AGENT_CONTAINER=<имя>` команда `docker run …` сначала делает `docker rm -f <имя>`, потом запускает настоящий docker с `--name <имя>` и переменными `GIT_CONFIG_*`. Остальные команды проходят без изменений. Канал кладёт папку обёртки первой в `PATH` и задаёт имя `dsh-agent-<id>`.

- [ ] Тесты с поддельным docker: порядок `rm -f`, `run`; имя и переменные стоят до образа; без имени и для `build` аргументы не меняются. С этими переменными `git remote get-url --push origin` отдаёт заблокированный адрес для `git@`, `ssh://`, `https://`, а `git remote get-url origin` прежний. Настоящего push в тестах нет.
- [ ] Увидеть падение, реализовать, зелёные тесты, коммит.

### Task 4: команда для терминала и приёмка

**Files:** Create `bin/clodik-channel.js`, `README.md`

**Interfaces, produces:** `node bin/clodik-channel.js --id <id> --cwd <папка> [--command "<команда>"]`. Строка отправляется репликой, во время работы: на ходу. `/stop` прерывает, `/exit` закрывает.

- [ ] Команда и README с приёмкой на Mac: задание; вопрос и ответ; `docker kill` посреди работы; реплика на ходу; `git remote get-url --push origin` внутри контейнера.
- [ ] Прогон на настоящем `claude-agent-acp`: запоминание, убийство процесса посреди реплики, продолжение.
- [ ] Коммит.
