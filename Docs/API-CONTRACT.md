# Klan API contract

Base `/api`. DTOs in Project/src/shared/contracts.ts. All routes except health and auth require HTTP-only cookie session. Errors `{error:{code,message}}`. Success `{data:T}`, list `{data:T[],meta:{page,limit,total,pages}}`. Dates ISO. Internal IDs are strings. Challenge cards include `teamCount` for distinct teams with enrolled participants and the per-participant goal. Numeric public IDs are stable for users and every entity type. Detail URLs accept either identifier. Every server mutation validates input and emits activity + WebSocket invalidation after committing.

- GET /health; GET /auth/config -> {demo,botUsername}, with a null username until the bot connects; POST /auth/demo -> User (development only)
- GET /auth/me -> User; POST /auth/logout
- An authenticated browser request renews the session cookie for seven days. Activity during a five-minute write batch uses the last request time. WebSocket validation does not renew sessions. Idle sessions are denied at seven days and purged when a successful login issues a new session. Legacy rows without activity timestamps retain their stored deadline until used.
- GET /auth/sessions returns only the caller's live browser sessions. The response contains `items` with opaque `id`, `current`, `browser`, `os`, `ip`, `createdAt` and `lastActiveAt`, plus `serverTime` and `revokeOthersAfter`. Unknown device fields and legacy timestamps are null. DELETE /auth/sessions/:id ends one session. DELETE /auth/sessions/others keeps the current session. Both return 204. Ending another session requires the acting session to be at least 24 hours old (403 SESSION_TOO_NEW). Self logout is always available.
- GET /admin/access returns `{revision, membersOnly, admins, groups}`. POST /admin/access/resolve accepts `{address}` (public Telegram handle, public t.me link or negative numeric chat ID) and returns `{id,title}`. PUT /admin/access accepts `{revision,membersOnly,adminIds,groups:[{id,title}]}` and returns updated settings. All three require an administrator. A stale revision returns 409. A selected internal profile requires a verified Telegram binding to sign in.
- POST /auth/telegram/start -> {id,botUrl,expiresAt,displayCode}; GET /auth/telegram/status/:id -> {status:'pending'|'approved'|'expired'|'rejected'|'denied',user?:User} (sets session after approval in Telegram); POST /auth/telegram/cancel/:id -> 204 (cancels the initiating browser's request)
- GET /users|events|teams|challenges|news|feedback|books|rules with page,limit,q,sort (`name`, `-name`, `createdAt`, `-createdAt`),status,category,tag (comma-separated names; legacy IDs accepted),city
- GET /:resource?view=cards returns list fields, `participantCount` and `readerCount`. Team pages request `limit=30`.
- GET /admin/users/:id/sessions requires `members.manage`. It returns `{items}` with the same safe fields as the owner's list, ordered by recent activity. This is read-only. The response excludes expired sessions, credentials and revocation settings. Session revocation remains owner-only.
- GET /admin/users/:id/deletion-preview requires `members.manage`. It returns `MemberDeletionPreview` from `src/shared/member-deletion.ts`. Counts include all stored sessions (also expired ones). The response contains no personal record contents. Retained counts refer to shared checklist definitions, publications and organized events that lose their link to the profile.
- DELETE /users/:id?revision=... requires `members.manage`. The client sends the preview revision. A different target or changed counts return 409 `DELETION_CHANGED` without changes. Legacy clients may omit the revision. Both preview and deletion reject the caller's own profile with 409 `SELF_DELETE`. Deletion removes the member's linked records atomically. The server disconnects revoked sessions after commit. Activity and audit history are retained.
- GET /admin/users requires `members.manage` and returns paginated user cards. Optional `missing` is a comma-separated intersection of `telegram,login,city,tags,bio,facts,achievements,teams,results`, applied before pagination together with search and sort. Telegram uses the account binding. Login uses issued sessions and recorded sign-ins/sign-outs. Team history includes archived rosters, joins, departures, exclusions and team references in challenges. Results count positive confirmed entries, including archived challenges. Profile facts exclude hidden import notes. Authentication IDs and activity details are never returned by this list.
- Compact user references in member cards, detail dictionaries, geography, analytics and activity include available name parts, callsign and `hasActiveTeam`. The membership flag uses the current roster of active teams. Each challenge result retains its original scoring team.
- GET /:resource/:id -> User or Entity. With `view=detail`, entity responses include `people` and `teams` dictionaries. A nested user or team reference is its zero-based array index. Results and pending results preserve their order, dates and values. For challenges, the team dictionary also includes every visible team with zero or more entries. A challenge goal has `scope: "participant"`. Its positive `target` applies to one enrolled person. Team and challenge targets multiply it by their distinct enrolled members, including solo members in the overall target.
- GET /dashboard?view=cards includes card summaries, the first five activity entries and `activityTotal`. GET /tags?usage=1 includes the member count for each tag.
- The compact dashboard also returns `teamRanking` with the challenge reference, unit and up to four published teams ordered by their confirmed team results. Among challenges with team results it selects the most recently started ongoing one, falling back to the most recently finished one. Without any confirmed team results the ranking is null.
- POST /:resource, PATCH /:resource/:id, DELETE /:resource/:id (content managers; members may create feedback and books, edit their own feedback and profile)
- POST /books accepts title, description, category, optional bookAuthor (up to 200 characters) and tags. The authenticated contributor is the publication author. Older clients may still send content. New books default to published. Only content managers may choose another status, edit or delete books.
- Feedback list and detail responses include `likes: {count, liked}` for the signed-in viewer. PUT /:resource/:id/like with `{liked: true | false}` sets that viewer's vote and returns the summary. The resource must have likes enabled (currently feedback). Both internal and public IDs work. Repeating a request leaves the vote count unchanged.
- POST /feedback accepts a title, section name in `category` and the request text in `content`. Description and tags are optional. New feedback always starts as `open`, including for administrators. Cards without a description preview up to 240 characters of the request text.
- PATCH /feedback/:id with just `{status}` changes a request to `open`, `in_progress`, `resolved` or `closed`. Only administrators can set a feedback status. The original creation timestamp is preserved.
- PATCH /admin/users/:id edits a profile with the `members.manage` capability, including the administrator’s own profile. An actual change to `username` (set, replace or clear) requires `usernameChangeComment`, trimmed, 1–1000 characters. The same rule applies to edits of another member via PATCH /users/:id. The audit and profile update commit together. The reason is private.
- PATCH /users/:id accepts name, firstName, lastName, middleName, callsign, username, birthDate, clanJoinedOn, bio, location, facts, interests, achievements and tags for the user’s own profile. Facts and achievements may include a date. Optional `clanJoinedOn` stores the actual membership date (YYYY-MM-DD). Send `null` to clear it. The server records account creation independently in `joinedAt`.
- POST /users/:id/tags {name} creates/assigns a normalized one-word tag to the current user's profile
- GET /tags; POST /tags {name}; GET /items; POST /items {name}
- Team listings default to ascending Russian name order. Compact team details include `participants[].teamRole` (default `member`) and separate lists of ongoing (`activeTeamChallenges`) and finished (`teamChallenges`) challenges the team entered. Each list is newest first. Each summary includes distinct enrolled `members`, `personalTarget`, team `target`, confirmed `score` and `unit`.
- PUT /teams/:id/members/:userId/role accepts `{role}` (`captain`, `deputy` or `member`). POST /teams/:id/members/:userId/exclude requires `{comment}` (1–1000 characters after trimming). Both require `members.manage`.
- POST /events|teams|challenges/:id/join {teamId?}; DELETE /events|teams|challenges/:id/join
- POST /events and PATCH /events/:id accept optional `capacity` (positive integer up to 100000, null for unlimited) and `organizer` (one of {userId}, {name}, or null). PATCH preserves omitted fields. The author is independent of the organizer. Detail responses resolve a member organizer in `organizerUser` (people index for compact detail).
- PUT /events/:id/items {items: [{id?,name,quantity?}], comment?} updates the signed-in attendee. An item without an ID reuses a matching catalog entry or creates one on save. Up to 50 items, quantities 1–999 (default 1), plain-text comment up to 1000 characters. Omitting the comment keeps it. Sending an empty string clears it.
- PUT /challenges/:id/results {date:'YYYY-MM-DD',value:number} (own participant, before challenge finish, date within schedule and not future). Challenge dates and today use the optional IANA `schedule.timeZone` set by the organizer, defaulting to `Europe/Moscow` for existing records. Start and end are still exact ISO instants.
  The submitted number replaces the total for that day, including zero. With `?view=day` the response contains only `{data:{date,value}}`.
- Counted exercises and visits use whole numbers for new goals and results. Distance and geographic coordinates accept decimals.
- PUT /books/:id/read {read:boolean}
- GET /location-catalog/countries returns countries with two-letter codes and aliases. GET /location-catalog/cities accepts country, q, page and limit and returns matching cities with region and nullable coordinates.
- POST /location-catalog/countries and PATCH /location-catalog/countries/:code accept {code,name}. POST /location-catalog/countries/:code/cities and PATCH /location-catalog/countries/:code/cities/:id accept {name,region,lat,lng}. Catalog mutations require `catalog.manage`. Coordinates can both be null. Country codes and city IDs are stable, and previous names remain search aliases.
- GET /presence/users accepts page and limit and returns public display identities for the currently connected users in connection order. This authenticated endpoint uses the same presence set as /ws.
- GET /stats includes `challenges` with current or final individual and team podiums. Each contains up to three places with positive confirmed scores in descending order. Ties use the same name and ID ordering as the challenge page.
- GET /dashboard -> Dashboard; GET /activity (paginated); GET /stats -> Statistics
- GET /users/me/export -> own profile JSON; POST /users/me/import {profile:{name,bio,location,facts,interests,achievements,tags}} -> User
- WebSocket /ws with session cookie. Messages `{type:'invalidate',resource:string}` or `{type:'activity',data:Activity}`. Client refetches only affected data. After authentication, the server sends one presence snapshot `{type:'presence',online:string[]}` followed by batched `{type:'presence',joined:string[],left:string[]}` updates. IDs are internal user IDs. A member stays online while any authenticated tab is connected. Unresponsive connections expire after a missed heartbeat.

The bot uses JSON POST requests under `/internal/telegram` with `Authorization: Bearer <BOT_INTERNAL_SECRET>`. `/updates` accepts a Telegram update, `/commands` registers the bot identity and waits up to 20 seconds for work, and `/command-result` acknowledges a command. The public gateway must block the entire prefix. See [architecture.md](architecture.md).

Frontend routes: /login, /, /users, /users/:id, /events, /events/:id, /teams, /teams/:id, /challenges, /challenges/:id, /news, /news/:id, /feedback, /feedback/:id, /books, /books/:id, /rules, /rules/:id, /stats, /admin, /profile/import.

### Чек-лист дня

Все маршруты требуют сессии. Контекст участника определяется сервером.

- `GET /api/checklist?month=YYYY-MM` возвращает `data.items` по убыванию числа участников и только свои `data.marks` за выбранный месяц.
- `POST /api/checklist` создаёт позицию с полями `name` и `unit` (`minutes`, `count`, `fact`) и добавляет её создателю.
- `PUT /api/checklist/:id/membership` с телом `{}` добавляет позицию себе. Повторный запрос сохраняет прежнее число участников.
- `PUT /api/checklist/:id` обновляет название и тип. Собственную личную позицию может редактировать автор, совместную — администратор. При наличии отметок смена типа возвращает HTTP 409.
- `PUT /api/checklist/:id/marks/YYYY-MM-DD` принимает `value` для своей позиции. Количество — целое неотрицательное число, факт — логическое значение. Значение `null` очищает ячейку. Дата календарная, без пересчёта часового пояса.
- В ответе за месяц поле `priority` показывает личный приоритет позиции в этом месяце. Участник меняет его через `PUT /api/checklist/:id/priority/YYYY-MM` с логическим полем `priority`.
- `DELETE /api/checklist/:id/membership` убирает позицию из личного списка. Отметки и приоритеты восстанавливаются при повторном добавлении.
- При совпадении названия и единицы измерения создание дубликата возвращает HTTP 409.

### Личные заметки

- GET /api/notes возвращает только свои записи (id, text, createdAt, status), новые сверху. Клиент фильтрует их по локальной дате создания и статусу.
- POST /api/notes принимает text (1–5000 символов) и возвращает запись со статусом active. Клиент передаёт распознанный текст без аудио. Сервер не проверяет способ ввода.
- PUT /api/notes/:id/status принимает status (active или archive). Чужая запись возвращает 404. Текст сохранённой заметки не редактируется.

### Слепок дня

- GET /api/snapshot/YYYY-MM-DD возвращает личные занятия items (id, name, killer) и slots — соответствия номера четверти часа и id занятия.
- PUT /api/snapshot/YYYY-MM-DD принимает slot (0–95), offset в минутах по Date.getTimezoneOffset() и item (id, null для очистки или объект с name и killer для создания). Возвращает обновлённый день.
- PUT /api/snapshot/items/:id/killer принимает логическое killer. Метка действует во всей истории автора.
- Автор определяется по сессии, в том числе для администраторов. Данные не публикуются в ленте.
