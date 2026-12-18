const KANBAN_STATUSES: [&str; 6] = [
    "todo",
    "in_progress",
    "in_review",
    "done",
    "escalated",
    "cancelled",
];

fn kanban_alert_status(status: &str) -> bool {
    status == "done" || status == "escalated"
}

fn kanban_board_event(project_id: &str) -> serde_json::Value {
    serde_json::json!({"kind": "board", "project_id": project_id})
}

fn kanban_board_delta_event(
    project_id: &str,
    cards: Vec<serde_json::Value>,
    removed_ids: Vec<String>,
    columns: serde_json::Value,
) -> serde_json::Value {
    serde_json::json!({
        "kind": "board",
        "project_id": project_id,
        "cards": cards,
        "removed_ids": removed_ids,
        "columns": columns,
    })
}

fn kanban_column_ids(
    conn: &rusqlite::Connection,
    project_id: &str,
    status: &str,
) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare("SELECT id FROM cards WHERE project_id = ?1 AND status = ?2 ORDER BY priority, position, id")
        .map_err(|err| err.to_string())?;
    stmt.query_map(rusqlite::params![project_id, status], |row| row.get(0))
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())
}

fn kanban_columns_event(
    conn: &rusqlite::Connection,
    project_id: &str,
    statuses: &[String],
) -> Result<serde_json::Value, String> {
    let mut columns = serde_json::Map::new();
    for status in KANBAN_STATUSES {
        if statuses.iter().any(|changed| changed == status) {
            columns.insert(
                status.to_string(),
                serde_json::json!(kanban_column_ids(conn, project_id, status)?),
            );
        }
    }
    Ok(serde_json::Value::Object(columns))
}

fn kanban_card_json(
    conn: &rusqlite::Connection,
    card_id: &str,
) -> Result<serde_json::Value, String> {
    conn.query_row(
        "SELECT id, project_id, title, body, tags_json, status, position, created_at, updated_at, sa_id, priority FROM cards WHERE id = ?1",
        [card_id],
        |row| {
            let tags: String = row.get(4)?;
            Ok(serde_json::json!({
                "id": row.get::<_, String>(0)?,
                "project_id": row.get::<_, String>(1)?,
                "title": row.get::<_, String>(2)?,
                "body": row.get::<_, String>(3)?,
                "tags": serde_json::from_str::<Vec<String>>(&tags).unwrap_or_default(),
                "status": row.get::<_, String>(5)?,
                "position": row.get::<_, i64>(6)?,
                "created_at": row.get::<_, i64>(7)?,
                "updated_at": row.get::<_, i64>(8)?,
                "sa_id": row.get::<_, Option<String>>(9)?,
                "priority": row.get::<_, i64>(10)?,
            }))
        },
    )
    .map_err(|err| err.to_string())
}

fn kanban_alert_event(
    project_id: &str,
    project_name: &str,
    card_id: &str,
    title: &str,
    status: &str,
) -> Option<serde_json::Value> {
    if !kanban_alert_status(status) {
        return None;
    }
    Some(serde_json::json!({
        "kind": "alert",
        "project_id": project_id,
        "project_name": project_name,
        "card_id": card_id,
        "title": title,
        "status": status,
    }))
}

fn kanban_frame_for(event: &serde_json::Value, watched: &str) -> Option<(&'static str, String)> {
    let kind = event.get("kind").and_then(|value| value.as_str())?;
    let project_id = event.get("project_id").and_then(|value| value.as_str()).unwrap_or("");
    match kind {
        "board" if watched.is_empty() || project_id == watched => Some(("board", event.to_string())),
        "alert" => {
            let status = event.get("status").and_then(|value| value.as_str()).unwrap_or("");
            if kanban_alert_status(status) {
                Some(("alert", event.to_string()))
            } else {
                None
            }
        }
        _ => None,
    }
}

fn kanban_publish(tx: &broadcast::Sender<String>, events: &[serde_json::Value]) {
    for event in events {
        let _ = tx.send(event.to_string());
    }
}

fn kanban_take_live(value: &mut serde_json::Value) -> Vec<serde_json::Value> {
    value
        .as_object_mut()
        .and_then(|object| object.remove("_live"))
        .and_then(|live| live.as_array().cloned())
        .unwrap_or_default()
}

fn kanban_finish(state: &AppState, result: Result<serde_json::Value, String>) -> Response<Body> {
    match result {
        Ok(mut value) => {
            kanban_publish(&state.kanban_events, &kanban_take_live(&mut value));
            Json(value).into_response()
        }
        Err(message) => json_error(StatusCode::BAD_REQUEST, &message),
    }
}

fn kanban_project_name(conn: &rusqlite::Connection, project_id: &str) -> String {
    conn.query_row(
        "SELECT name FROM projects WHERE id = ?1",
        [project_id],
        |row| row.get(0),
    )
    .unwrap_or_default()
}

#[derive(Deserialize)]
struct KanbanEventsQuery {
    project: String,
}

async fn kanban_events(
    State(state): State<Arc<AppState>>,
    Query(query): Query<KanbanEventsQuery>,
) -> Sse<impl futures_core::Stream<Item = Result<SseEvent, Infallible>>> {
    let watched = query.project;
    let mut rx = state.kanban_events.subscribe();
    let stream = async_stream::stream! {
        loop {
            match rx.recv().await {
                Ok(text) => {
                    if let Ok(event) = serde_json::from_str::<serde_json::Value>(&text)
                        && let Some((name, data)) = kanban_frame_for(&event, &watched)
                    {
                        yield Ok(SseEvent::default().event(name).data(data));
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    yield Ok(SseEvent::default().event("board").data(kanban_board_event(&watched).to_string()));
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    };
    Sse::new(stream).keep_alive(KeepAlive::default())
}

fn kanban_open(home: &Path) -> Result<rusqlite::Connection, String> {
    let dir = home.join("yahu");
    std::fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
    let path = dir.join("kanban.db");
    let mut conn = rusqlite::Connection::open(&path).map_err(|err| err.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
            .map_err(|err| err.to_string())?;
    }
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS projects (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            prefix TEXT,
            next_card INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS cards (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES projects(id),
            title TEXT NOT NULL,
            body TEXT NOT NULL,
            tags_json TEXT NOT NULL,
            status TEXT NOT NULL,
            position INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            sa_id TEXT,
            priority INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS cards_project_status_position
            ON cards(project_id, status, position);
        CREATE TABLE IF NOT EXISTS events (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            card_id TEXT NOT NULL,
            title TEXT NOT NULL,
            status TEXT NOT NULL,
            source TEXT,
            created_at INTEGER NOT NULL,
            seq INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS events_project_seq
            ON events(project_id, seq);",
    )
    .map_err(|err| err.to_string())?;
    kanban_ensure_sa_id_column(&conn)?;
    kanban_ensure_priority_column(&conn)?;
    kanban_assign_card_ids(&mut conn)?;
    Ok(conn)
}

fn kanban_ensure_sa_id_column(conn: &rusqlite::Connection) -> Result<(), String> {
    let mut stmt = conn
        .prepare("PRAGMA table_info(cards)")
        .map_err(|err| err.to_string())?;
    let names = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?;
    if names.iter().any(|name| name == "sa_id") {
        return Ok(());
    }
    conn.execute("ALTER TABLE cards ADD COLUMN sa_id TEXT", [])
        .map_err(|err| err.to_string())?;
    Ok(())
}

fn kanban_ensure_priority_column(conn: &rusqlite::Connection) -> Result<(), String> {
    let mut stmt = conn
        .prepare("PRAGMA table_info(cards)")
        .map_err(|err| err.to_string())?;
    let names = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?;
    if names.iter().any(|name| name == "priority") {
        return Ok(());
    }
    conn.execute(
        "ALTER TABLE cards ADD COLUMN priority INTEGER NOT NULL DEFAULT 0",
        [],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

fn kanban_status_needs_sa_id(status: &str) -> bool {
    matches!(status, "in_progress" | "in_review")
}

fn kanban_normalize_sa_id(value: &str) -> Result<String, String> {
    let sa_id = value.trim();
    if sa_id.is_empty() {
        return Err("sa_id required".to_string());
    }
    if sa_id.chars().count() > 200 {
        return Err("sa_id too long".to_string());
    }
    Ok(sa_id.to_string())
}

fn kanban_table_columns(conn: &rusqlite::Connection, table: &str) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|err| err.to_string())?;
    stmt.query_map([], |row| row.get::<_, String>(1))
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())
}

fn kanban_ensure_project_columns(conn: &rusqlite::Connection) -> Result<(), String> {
    let names = kanban_table_columns(conn, "projects")?;
    if !names.iter().any(|name| name == "prefix") {
        conn.execute("ALTER TABLE projects ADD COLUMN prefix TEXT", [])
            .map_err(|err| err.to_string())?;
    }
    if !names.iter().any(|name| name == "next_card") {
        conn.execute(
            "ALTER TABLE projects ADD COLUMN next_card INTEGER NOT NULL DEFAULT 1",
            [],
        )
        .map_err(|err| err.to_string())?;
    }
    Ok(())
}

fn kanban_random_prefix() -> Result<String, String> {
    let mut bytes = [0u8; 3];
    let mut file = std::fs::File::open("/dev/urandom").map_err(|err| err.to_string())?;
    file.read_exact(&mut bytes).map_err(|err| err.to_string())?;
    Ok(bytes
        .iter()
        .map(|byte| char::from(b'A' + (byte % 26)))
        .collect())
}

fn kanban_take_prefix(used: &mut HashSet<String>) -> Result<String, String> {
    for _ in 0..64 {
        let prefix = kanban_random_prefix()?;
        if used.insert(prefix.clone()) {
            return Ok(prefix);
        }
    }
    Err("card prefix exhausted".to_string())
}

fn kanban_prefixes_in_use(tx: &rusqlite::Transaction<'_>) -> Result<HashSet<String>, String> {
    let mut stmt = tx
        .prepare("SELECT prefix FROM projects WHERE prefix IS NOT NULL AND prefix != ''")
        .map_err(|err| err.to_string())?;
    stmt.query_map([], |row| row.get(0))
        .map_err(|err| err.to_string())?
        .collect::<Result<HashSet<_>, _>>()
        .map_err(|err| err.to_string())
}

fn kanban_assign_card_ids(conn: &mut rusqlite::Connection) -> Result<(), String> {
    kanban_ensure_project_columns(conn)?;
    let pending: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM projects WHERE prefix IS NULL OR prefix = ''",
            [],
            |row| row.get(0),
        )
        .map_err(|err| err.to_string())?;
    let indexed: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'projects_prefix'",
            [],
            |row| row.get(0),
        )
        .map_err(|err| err.to_string())?;
    if pending == 0 && indexed == 1 {
        return Ok(());
    }
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| err.to_string())?;
    let project_ids: Vec<String> = {
        let mut stmt = tx
            .prepare(
                "SELECT id FROM projects WHERE prefix IS NULL OR prefix = '' ORDER BY created_at, id",
            )
            .map_err(|err| err.to_string())?;
        stmt.query_map([], |row| row.get(0))
            .map_err(|err| err.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|err| err.to_string())?
    };
    let mut used = kanban_prefixes_in_use(&tx)?;
    for project_id in project_ids {
        let prefix = kanban_take_prefix(&mut used)?;
        let card_ids: Vec<String> = {
            let mut stmt = tx
                .prepare("SELECT id FROM cards WHERE project_id = ?1 ORDER BY created_at, id")
                .map_err(|err| err.to_string())?;
            stmt.query_map([&project_id], |row| row.get(0))
                .map_err(|err| err.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|err| err.to_string())?
        };
        for (index, old_id) in card_ids.iter().enumerate() {
            let new_id = format!("{prefix}-{}", index + 1);
            tx.execute("UPDATE cards SET id = ?1 WHERE id = ?2", [&new_id, old_id])
                .map_err(|err| err.to_string())?;
            tx.execute(
                "UPDATE events SET card_id = ?1 WHERE project_id = ?2 AND card_id = ?3",
                rusqlite::params![new_id, project_id, old_id],
            )
            .map_err(|err| err.to_string())?;
        }
        tx.execute(
            "UPDATE projects SET prefix = ?1, next_card = ?2 WHERE id = ?3",
            rusqlite::params![prefix, card_ids.len() as i64 + 1, project_id],
        )
        .map_err(|err| err.to_string())?;
    }
    tx.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS projects_prefix ON projects(prefix) WHERE prefix IS NOT NULL",
    )
    .map_err(|err| err.to_string())?;
    tx.commit().map_err(|err| err.to_string())?;
    Ok(())
}

fn kanban_alloc_card_id(tx: &rusqlite::Transaction<'_>, project_id: &str) -> Result<String, String> {
    let (prefix, seq): (String, i64) = tx
        .query_row(
            "SELECT prefix, next_card FROM projects WHERE id = ?1",
            [project_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|err| err.to_string())?;
    if prefix.is_empty() {
        return Err("project prefix missing".to_string());
    }
    tx.execute(
        "UPDATE projects SET next_card = next_card + 1 WHERE id = ?1",
        [project_id],
    )
    .map_err(|err| err.to_string())?;
    Ok(format!("{prefix}-{seq}"))
}

fn kanban_new_id() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    let mut file = std::fs::File::open("/dev/urandom").map_err(|err| err.to_string())?;
    file.read_exact(&mut bytes).map_err(|err| err.to_string())?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn kanban_create_project(home: &Path, name: &str) -> Result<serde_json::Value, String> {
    let mut conn = kanban_open(home)?;
    let id = kanban_new_id()?;
    let created_at = now_secs() as i64;
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| err.to_string())?;
    let mut used = kanban_prefixes_in_use(&tx)?;
    let prefix = kanban_take_prefix(&mut used)?;
    tx.execute(
        "INSERT INTO projects (id, name, created_at, prefix, next_card) VALUES (?1, ?2, ?3, ?4, 1)",
        rusqlite::params![id, name, created_at, prefix],
    )
    .map_err(|err| err.to_string())?;
    tx.commit().map_err(|err| err.to_string())?;
    Ok(serde_json::json!({
        "id": id,
        "name": name,
        "created_at": created_at
    }))
}

fn kanban_require_status(status: &str) -> Result<(), String> {
    if KANBAN_STATUSES.contains(&status) {
        Ok(())
    } else {
        Err("unknown status".to_string())
    }
}

fn kanban_normalize_tags(value: &serde_json::Value) -> Result<Vec<String>, String> {
    let tags = value.as_array().ok_or_else(|| "invalid tags".to_string())?;
    if tags.len() > 12 {
        return Err("too many tags".to_string());
    }
    let mut normalized = Vec::with_capacity(tags.len());
    for tag in tags {
        let text = tag.as_str().ok_or_else(|| "invalid tag".to_string())?;
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Err("empty tag".to_string());
        }
        if trimmed.chars().count() > 32 {
            return Err("tag too long".to_string());
        }
        normalized.push(trimmed.to_string());
    }
    Ok(normalized)
}

fn kanban_normalize_name(value: &str) -> Result<String, String> {
    let name = value.trim();
    if name.is_empty() {
        return Err("name required".to_string());
    }
    if name.chars().count() > 200 {
        return Err("name too long".to_string());
    }
    Ok(name.to_string())
}

fn kanban_normalize_title(value: &str) -> Result<String, String> {
    let title = value.trim();
    if title.is_empty() {
        return Err("title required".to_string());
    }
    if title.chars().count() > 200 {
        return Err("title too long".to_string());
    }
    Ok(title.to_string())
}

fn kanban_normalize_body(value: &str) -> Result<String, String> {
    if value.chars().count() > 20_000 {
        return Err("body too long".to_string());
    }
    Ok(value.to_string())
}

fn kanban_normalize_priority(value: &serde_json::Value) -> Result<i64, String> {
    value
        .as_i64()
        .ok_or_else(|| "invalid priority".to_string())
}

fn kanban_create_card(
    home: &Path,
    project_id: &str,
    title: &str,
    body: &str,
    status: &str,
    tags: &[String],
    sa_id: Option<&str>,
    priority: i64,
) -> Result<serde_json::Value, String> {
    let created = kanban_create_cards(
        home,
        project_id,
        &[KanbanCardDraft {
            title: title.to_string(),
            body: body.to_string(),
            status: status.to_string(),
            tags: tags.to_vec(),
            sa_id: sa_id.map(str::to_string),
            priority,
        }],
        None,
    )?;
    let mut card = created
        .into_iter()
        .next()
        .ok_or_else(|| "card not created".to_string())?;
    let metadata_conn = kanban_open(home).ok();
    let name = metadata_conn
        .as_ref()
        .map(|conn| kanban_project_name(conn, project_id))
        .unwrap_or_default();
    let id = card["id"].as_str().unwrap_or("").to_string();
    let created_title = card["title"].as_str().unwrap_or("").to_string();
    let created_status = card["status"].as_str().unwrap_or("").to_string();
    let columns = metadata_conn
        .as_ref()
        .and_then(|conn| kanban_columns_event(conn, project_id, std::slice::from_ref(&created_status)).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    let mut live = vec![kanban_board_delta_event(
        project_id,
        vec![card.clone()],
        Vec::new(),
        columns,
    )];
    if let Some(alert) = kanban_alert_event(project_id, &name, &id, &created_title, &created_status) {
        live.push(alert);
    }
    card["_live"] = serde_json::json!(live);
    Ok(card)
}

struct KanbanCardDraft {
    title: String,
    body: String,
    status: String,
    tags: Vec<String>,
    sa_id: Option<String>,
    priority: i64,
}

fn kanban_create_cards(
    home: &Path,
    project_id: &str,
    drafts: &[KanbanCardDraft],
    source: Option<&str>,
) -> Result<Vec<serde_json::Value>, String> {
    let mut conn = kanban_open(home)?;
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| err.to_string())?;
    let exists: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM projects WHERE id = ?1",
            [project_id],
            |row| row.get(0),
        )
        .map_err(|err| err.to_string())?;
    if exists == 0 {
        return Err("project not found".to_string());
    }
    let mut cards = Vec::with_capacity(drafts.len());
    for draft in drafts {
        kanban_require_status(&draft.status)?;
        let id = kanban_alloc_card_id(&tx, project_id)?;
        let now = now_secs() as i64;
        let tags_json = serde_json::to_string(&draft.tags).map_err(|err| err.to_string())?;
        tx.execute(
            "INSERT INTO cards (
                id, project_id, title, body, tags_json, status, position, created_at, updated_at, sa_id, priority
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, -1, ?7, ?7, ?8, ?9)",
            rusqlite::params![
                id,
                project_id,
                draft.title,
                draft.body,
                tags_json,
                draft.status,
                now,
                draft.sa_id,
                draft.priority
            ],
        )
        .map_err(|err| err.to_string())?;
        kanban_renumber(&tx, project_id, &draft.status)?;
        kanban_record_event(&tx, project_id, &id, &draft.title, &draft.status, source)?;
        let position: i64 = tx
            .query_row("SELECT position FROM cards WHERE id = ?1", [&id], |row| row.get(0))
            .map_err(|err| err.to_string())?;
        cards.push(serde_json::json!({
            "id": id,
            "project_id": project_id,
            "title": draft.title,
            "body": draft.body,
            "tags": draft.tags,
            "status": draft.status,
            "position": position,
            "priority": draft.priority,
            "created_at": now,
            "updated_at": now,
            "sa_id": draft.sa_id
        }));
    }
    tx.commit().map_err(|err| err.to_string())?;
    Ok(cards)
}

fn kanban_get_project(home: &Path, project_id: &str) -> Result<serde_json::Value, String> {
    let conn = kanban_open(home)?;
    let (name, created_at): (String, i64) = conn
        .query_row(
            "SELECT name, created_at FROM projects WHERE id = ?1",
            [project_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|err| err.to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT id, project_id, title, body, tags_json, status, position, created_at, updated_at, sa_id, priority
             FROM cards WHERE project_id = ?1 ORDER BY priority, position, id",
        )
        .map_err(|err| err.to_string())?;
    let cards = stmt
        .query_map([project_id], |row| {
            let tags: String = row.get(4)?;
            Ok(serde_json::json!({
                "id": row.get::<_, String>(0)?,
                "project_id": row.get::<_, String>(1)?,
                "title": row.get::<_, String>(2)?,
                "body": row.get::<_, String>(3)?,
                "tags": serde_json::from_str::<Vec<String>>(&tags).unwrap_or_default(),
                "status": row.get::<_, String>(5)?,
                "position": row.get::<_, i64>(6)?,
                "created_at": row.get::<_, i64>(7)?,
                "updated_at": row.get::<_, i64>(8)?,
                "sa_id": row.get::<_, Option<String>>(9)?,
                "priority": row.get::<_, i64>(10)?
            }))
        })
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?;
    let columns = KANBAN_STATUSES
        .iter()
        .map(|status| {
            let column_cards: Vec<_> = cards
                .iter()
                .filter(|card| card["status"] == *status)
                .cloned()
                .collect();
            serde_json::json!({ "status": status, "cards": column_cards })
        })
        .collect::<Vec<_>>();
    Ok(serde_json::json!({
        "id": project_id,
        "name": name,
        "created_at": created_at,
        "columns": columns
    }))
}

fn kanban_json(result: Result<serde_json::Value, String>) -> Response<Body> {
    match result {
        Ok(value) => Json(value).into_response(),
        Err(message) => json_error(StatusCode::BAD_REQUEST, &message),
    }
}

async fn list_kanban_projects(State(state): State<Arc<AppState>>) -> Response<Body> {
    let home = state.hermes_home.clone();
    let result = tokio::task::spawn_blocking(move || kanban_list_projects(&home)).await;
    kanban_json(result.unwrap_or_else(|_| Err("kanban task failed".to_string())))
}

fn kanban_list_projects(home: &Path) -> Result<serde_json::Value, String> {
    let conn = kanban_open(home)?;
    let mut stmt = conn
        .prepare(
            "SELECT p.id, p.name, p.created_at,
                    COALESCE(SUM(CASE WHEN c.status = 'in_progress' THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN c.status = 'in_review' THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN c.status = 'todo' THEN 1 ELSE 0 END), 0)
             FROM projects p
             LEFT JOIN cards c ON c.project_id = p.id
             GROUP BY p.id, p.name, p.created_at
             ORDER BY
               COALESCE(SUM(CASE WHEN c.status IN ('in_progress', 'in_review') THEN 1 ELSE 0 END), 0) DESC,
               COALESCE(SUM(CASE WHEN c.status = 'todo' THEN 1 ELSE 0 END), 0) DESC,
               p.created_at DESC, p.id DESC",
        )
        .map_err(|err| err.to_string())?;
    let projects = stmt
        .query_map([], |row| {
            Ok(serde_json::json!({
                "id": row.get::<_, String>(0)?,
                "name": row.get::<_, String>(1)?,
                "created_at": row.get::<_, i64>(2)?,
                "in_progress": row.get::<_, i64>(3)?,
                "in_review": row.get::<_, i64>(4)?,
                "todo": row.get::<_, i64>(5)?,
            }))
        })
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?;
    Ok(serde_json::json!({"projects": projects}))
}

async fn create_kanban_project(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Response<Body> {
    let name = body
        .get("name")
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .to_string();
    let home = state.hermes_home.clone();
    let result = tokio::task::spawn_blocking(move || kanban_create_project(&home, &name)).await;
    kanban_json(result.unwrap_or_else(|_| Err("kanban task failed".to_string())))
}

async fn create_kanban_card(
    State(state): State<Arc<AppState>>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<serde_json::Value>,
) -> Response<Body> {
    let title = match kanban_normalize_title(
        body.get("title").and_then(|value| value.as_str()).unwrap_or(""),
    ) {
        Ok(title) => title,
        Err(message) => return json_error(StatusCode::BAD_REQUEST, &message),
    };
    let card_body = match kanban_normalize_body(
        body.get("body").and_then(|value| value.as_str()).unwrap_or(""),
    ) {
        Ok(card_body) => card_body,
        Err(message) => return json_error(StatusCode::BAD_REQUEST, &message),
    };
    let status = body
        .get("status")
        .and_then(|value| value.as_str())
        .unwrap_or("todo")
        .to_string();
    let tags = match body.get("tags") {
        Some(value) => match kanban_normalize_tags(value) {
            Ok(tags) => tags,
            Err(message) => return json_error(StatusCode::BAD_REQUEST, &message),
        },
        None => Vec::new(),
    };
    let priority = match body.get("priority") {
        Some(value) => match kanban_normalize_priority(value) {
            Ok(priority) => priority,
            Err(message) => return json_error(StatusCode::BAD_REQUEST, &message),
        },
        None => 0,
    };
    let home = state.hermes_home.clone();
    let result = tokio::task::spawn_blocking(move || {
        kanban_create_card(&home, &project_id, &title, &card_body, &status, &tags, None, priority)
    })
    .await;
    kanban_finish(&state, result.unwrap_or_else(|_| Err("kanban task failed".to_string())))
}

async fn patch_kanban_card(
    State(state): State<Arc<AppState>>,
    AxumPath(card_id): AxumPath<String>,
    Json(body): Json<serde_json::Value>,
) -> Response<Body> {
    let home = state.hermes_home.clone();
    let result = tokio::task::spawn_blocking(move || kanban_patch_card(&home, &card_id, &body)).await;
    kanban_finish(&state, result.unwrap_or_else(|_| Err("kanban task failed".to_string())))
}

async fn delete_kanban_card(
    State(state): State<Arc<AppState>>,
    AxumPath(card_id): AxumPath<String>,
) -> Response<Body> {
    let home = state.hermes_home.clone();
    let result = tokio::task::spawn_blocking(move || kanban_delete_card(&home, &card_id)).await;
    kanban_finish(&state, result.unwrap_or_else(|_| Err("kanban task failed".to_string())))
}

async fn delete_kanban_project(
    State(state): State<Arc<AppState>>,
    AxumPath(project_id): AxumPath<String>,
) -> Response<Body> {
    let home = state.hermes_home.clone();
    let result = tokio::task::spawn_blocking(move || kanban_delete_project(&home, &project_id)).await;
    kanban_json(result.unwrap_or_else(|_| Err("kanban task failed".to_string())))
}

async fn rename_kanban_project(
    State(state): State<Arc<AppState>>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<serde_json::Value>,
) -> Response<Body> {
    let name = body
        .get("name")
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .to_string();
    let home = state.hermes_home.clone();
    let result =
        tokio::task::spawn_blocking(move || kanban_rename_project(&home, &project_id, &name)).await;
    kanban_json(result.unwrap_or_else(|_| Err("kanban task failed".to_string())))
}

fn kanban_patch_card(
    home: &Path,
    card_id: &str,
    body: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let mut conn = kanban_open(home)?;
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| err.to_string())?;
    let (project_id, old_status, old_title, old_body, old_tags_json, old_position, old_priority): (
        String,
        String,
        String,
        String,
        String,
        i64,
        i64,
    ) = tx
        .query_row(
            "SELECT project_id, status, title, body, tags_json, position, priority FROM cards WHERE id = ?1",
            [card_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            },
        )
        .map_err(|_| "card not found".to_string())?;
    let next_title = match body.get("title") {
        Some(value) => Some(kanban_normalize_title(
            value.as_str().ok_or_else(|| "title required".to_string())?,
        )?),
        None => None,
    };
    let next_body = match body.get("body") {
        Some(value) => Some(kanban_normalize_body(
            value.as_str().ok_or_else(|| "invalid body".to_string())?,
        )?),
        None => None,
    };
    let mut current_status = old_status.clone();
    if let Some(status_value) = body.get("status") {
        let status = status_value
            .as_str()
            .ok_or_else(|| "unknown status".to_string())?;
        kanban_require_status(status)?;
        if status != old_status {
            tx.execute(
                "UPDATE cards SET status = ?1, position = ?2, updated_at = ?3 WHERE id = ?4",
                rusqlite::params![status, i64::MAX, now_secs() as i64, card_id],
            )
            .map_err(|err| err.to_string())?;
            kanban_renumber(&tx, &project_id, &old_status)?;
            kanban_renumber(&tx, &project_id, status)?;
            current_status = status.to_string();
        }
    }
    let tags = if let Some(value) = body.get("tags") {
        let tags = kanban_normalize_tags(value)?;
        let tags_json = serde_json::to_string(&tags).map_err(|err| err.to_string())?;
        tx.execute(
            "UPDATE cards SET tags_json = ?1, updated_at = ?2 WHERE id = ?3",
            rusqlite::params![tags_json, now_secs() as i64, card_id],
        )
        .map_err(|err| err.to_string())?;
        tags
    } else {
        let tags_json: String = tx
            .query_row("SELECT tags_json FROM cards WHERE id = ?1", [card_id], |row| {
                row.get(0)
            })
            .map_err(|err| err.to_string())?;
        serde_json::from_str(&tags_json).unwrap_or_default()
    };
    if let Some(title) = &next_title {
        tx.execute(
            "UPDATE cards SET title = ?1, updated_at = ?2 WHERE id = ?3",
            rusqlite::params![title, now_secs() as i64, card_id],
        )
        .map_err(|err| err.to_string())?;
    }
    if let Some(card_body) = &next_body {
        tx.execute(
            "UPDATE cards SET body = ?1, updated_at = ?2 WHERE id = ?3",
            rusqlite::params![card_body, now_secs() as i64, card_id],
        )
        .map_err(|err| err.to_string())?;
    }
    let (title, card_body): (String, String) = tx
        .query_row(
            "SELECT title, body FROM cards WHERE id = ?1",
            [card_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|err| err.to_string())?;
    let mut priority = old_priority;
    if let Some(value) = body.get("priority") {
        priority = kanban_normalize_priority(value)?;
        tx.execute(
            "UPDATE cards SET priority = ?1, updated_at = ?2 WHERE id = ?3",
            rusqlite::params![priority, now_secs() as i64, card_id],
        )
        .map_err(|err| err.to_string())?;
    }
    if let Some(ids) = body.get("ids") {
        kanban_apply_ids(&tx, &project_id, &current_status, ids)?;
    }
    let tags_json = serde_json::to_string(&tags).unwrap_or_default();
    let mut changed = current_status != old_status
        || title != old_title
        || card_body != old_body
        || tags_json != old_tags_json
        || priority != old_priority;
    if let Some(ids) = body.get("ids").and_then(|value| value.as_array())
        && let Some(index) = ids.iter().position(|value| value.as_str() == Some(card_id))
    {
        priority = index as i64;
        changed |= index as i64 != old_position;
    }
    if changed {
        kanban_record_event(&tx, &project_id, card_id, &title, &current_status, None)?;
    }
    let mut changed_statuses = Vec::new();
    if current_status != old_status {
        changed_statuses.extend([old_status.clone(), current_status.clone()]);
    } else if body.get("ids").is_some() || priority != old_priority {
        changed_statuses.push(current_status.clone());
    }
    let columns = kanban_columns_event(&tx, &project_id, &changed_statuses)?;
    let project_name = kanban_project_name(&tx, &project_id);
    let card = kanban_card_json(&tx, card_id)?;
    tx.commit().map_err(|err| err.to_string())?;
    let mut live = vec![kanban_board_delta_event(
        &project_id,
        vec![card.clone()],
        Vec::new(),
        columns,
    )];
    if let Some(alert) = kanban_alert_event(
        &project_id,
        &project_name,
        card_id,
        &title,
        &current_status,
    ) && old_status != current_status
    {
        live.push(alert);
    }
    let mut result = serde_json::json!({
        "id": card_id,
        "project_id": project_id,
        "title": title,
        "body": card_body,
        "tags": tags,
        "priority": priority,
    });
    result["_live"] = serde_json::json!(live);
    Ok(result)
}

fn kanban_delete_card(home: &Path, card_id: &str) -> Result<serde_json::Value, String> {
    let mut conn = kanban_open(home)?;
    let tx = conn
        .transaction()
        .map_err(|err| err.to_string())?;
    let located = tx.query_row(
        "SELECT project_id, status, title FROM cards WHERE id = ?1",
        rusqlite::params![card_id],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        },
    );
    let (project_id, status, title) = match located {
        Ok(value) => value,
        Err(rusqlite::Error::QueryReturnedNoRows) => return Err("card not found".to_string()),
        Err(err) => return Err(err.to_string()),
    };
    kanban_record_event(&tx, &project_id, card_id, &title, &status, None)?;
    tx.execute(
        "DELETE FROM cards WHERE id = ?1",
        rusqlite::params![card_id],
    )
    .map_err(|err| err.to_string())?;
    kanban_renumber(&tx, &project_id, &status)?;
    let columns = kanban_columns_event(&tx, &project_id, std::slice::from_ref(&status))?;
    tx.commit().map_err(|err| err.to_string())?;
    Ok(serde_json::json!({
        "id": card_id,
        "_live": [kanban_board_delta_event(
            &project_id,
            Vec::new(),
            vec![card_id.to_string()],
            columns,
        )]
    }))
}

fn kanban_delete_project(home: &Path, project_id: &str) -> Result<serde_json::Value, String> {
    let mut conn = kanban_open(home)?;
    let tx = conn.transaction().map_err(|err| err.to_string())?;
    let located = tx.query_row(
        "SELECT 1 FROM projects WHERE id = ?1",
        rusqlite::params![project_id],
        |row| row.get::<_, i64>(0),
    );
    match located {
        Ok(_) => {}
        Err(rusqlite::Error::QueryReturnedNoRows) => return Err("project not found".to_string()),
        Err(err) => return Err(err.to_string()),
    }
    tx.execute(
        "DELETE FROM cards WHERE project_id = ?1",
        rusqlite::params![project_id],
    )
    .map_err(|err| err.to_string())?;
    tx.execute(
        "DELETE FROM events WHERE project_id = ?1",
        rusqlite::params![project_id],
    )
    .map_err(|err| err.to_string())?;
    tx.execute(
        "DELETE FROM projects WHERE id = ?1",
        rusqlite::params![project_id],
    )
    .map_err(|err| err.to_string())?;
    tx.commit().map_err(|err| err.to_string())?;
    Ok(serde_json::json!({ "id": project_id }))
}

fn kanban_rename_project(
    home: &Path,
    project_id: &str,
    name: &str,
) -> Result<serde_json::Value, String> {
    let name = kanban_normalize_name(name)?;
    let conn = kanban_open(home)?;
    let updated = conn
        .execute(
            "UPDATE projects SET name = ?1 WHERE id = ?2",
            rusqlite::params![name, project_id],
        )
        .map_err(|err| err.to_string())?;
    if updated == 0 {
        return Err("project not found".to_string());
    }
    Ok(serde_json::json!({ "id": project_id, "name": name }))
}

fn kanban_apply_ids(
    tx: &rusqlite::Transaction<'_>,
    project_id: &str,
    status: &str,
    ids_value: &serde_json::Value,
) -> Result<(), String> {
    let values = ids_value
        .as_array()
        .ok_or_else(|| "column ids must match exactly".to_string())?;
    let ids = values
        .iter()
        .map(|value| {
            value
                .as_str()
                .map(str::to_string)
                .ok_or_else(|| "column ids must match exactly".to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mut stmt = tx
        .prepare("SELECT id FROM cards WHERE project_id = ?1 AND status = ?2")
        .map_err(|err| err.to_string())?;
    let existing = stmt
        .query_map(rusqlite::params![project_id, status], |row| row.get::<_, String>(0))
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?;
    drop(stmt);
    let mut left = existing;
    let mut right = ids.clone();
    left.sort();
    right.sort();
    if left != right || right.windows(2).any(|pair| pair[0] == pair[1]) {
        return Err("column ids must match exactly".to_string());
    }
    for (index, id) in ids.iter().enumerate() {
        tx.execute(
            "UPDATE cards SET position = ?1, priority = ?1 WHERE id = ?2 AND project_id = ?3 AND status = ?4",
            rusqlite::params![index as i64, id, project_id, status],
        )
        .map_err(|err| err.to_string())?;
    }
    Ok(())
}

fn kanban_renumber(
    tx: &rusqlite::Transaction<'_>,
    project_id: &str,
    status: &str,
) -> Result<(), String> {
    let mut stmt = tx
        .prepare("SELECT id FROM cards WHERE project_id = ?1 AND status = ?2 ORDER BY position, id")
        .map_err(|err| err.to_string())?;
    let ids = stmt
        .query_map(rusqlite::params![project_id, status], |row| {
            row.get::<_, String>(0)
        })
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?;
    drop(stmt);
    for (index, id) in ids.iter().enumerate() {
        tx.execute(
            "UPDATE cards SET position = ?1 WHERE id = ?2",
            rusqlite::params![index as i64, id],
        )
        .map_err(|err| err.to_string())?;
    }
    Ok(())
}

fn kanban_reorder(
    home: &Path,
    project_id: &str,
    status: &str,
    ids: &[String],
) -> Result<serde_json::Value, String> {
    kanban_require_status(status)?;
    let mut conn = kanban_open(home)?;
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| err.to_string())?;
    let mut stmt = tx
        .prepare("SELECT id, title, position FROM cards WHERE project_id = ?1 AND status = ?2")
        .map_err(|err| err.to_string())?;
    let previous = stmt
        .query_map(rusqlite::params![project_id, status], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?;
    drop(stmt);
    let mut left = previous.iter().map(|row| row.0.clone()).collect::<Vec<_>>();
    let mut right = ids.to_vec();
    left.sort();
    right.sort();
    if left != right || right.windows(2).any(|pair| pair[0] == pair[1]) {
        return Err("column ids must match exactly".to_string());
    }
    for (index, id) in ids.iter().enumerate() {
        tx.execute(
            "UPDATE cards SET position = ?1, priority = ?1 WHERE id = ?2 AND project_id = ?3 AND status = ?4",
            rusqlite::params![index as i64, id, project_id, status],
        )
        .map_err(|err| err.to_string())?;
        if let Some((_, title, position)) = previous.iter().find(|row| row.0 == *id)
            && *position != index as i64
        {
            kanban_record_event(&tx, project_id, id, title, status, None)?;
        }
    }
    let columns = kanban_columns_event(&tx, project_id, &[status.to_string()])?;
    tx.commit().map_err(|err| err.to_string())?;
    Ok(serde_json::json!({
        "status": status,
        "ids": ids,
        "_live": [kanban_board_delta_event(project_id, Vec::new(), Vec::new(), columns)]
    }))
}

async fn reorder_kanban_column(
    State(state): State<Arc<AppState>>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<serde_json::Value>,
) -> Response<Body> {
    let status = body
        .get("status")
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .to_string();
    let ids = body
        .get("ids")
        .and_then(|value| value.as_array())
        .map(|values| {
            values
                .iter()
                .filter_map(|value| value.as_str().map(str::to_string))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let home = state.hermes_home.clone();
    let result = tokio::task::spawn_blocking(move || kanban_reorder(&home, &project_id, &status, &ids))
        .await;
    kanban_finish(&state, result.unwrap_or_else(|_| Err("kanban task failed".to_string())))
}

struct KanbanHistoryRow {
    id: String,
    card_id: String,
    title: String,
    status: String,
    source: Option<String>,
    created_at: i64,
    seq: i64,
}

fn kanban_history_event(row: &KanbanHistoryRow) -> serde_json::Value {
    let mut event = serde_json::json!({
        "id": row.id,
        "card_id": row.card_id,
        "title": row.title,
        "status": row.status,
        "created_at": row.created_at,
        "seq": row.seq,
    });
    if let Some(source) = &row.source {
        event["source"] = serde_json::Value::String(source.clone());
    }
    event
}

fn kanban_record_event(
    tx: &rusqlite::Transaction<'_>,
    project_id: &str,
    card_id: &str,
    title: &str,
    status: &str,
    source: Option<&str>,
) -> Result<(), String> {
    let id = kanban_new_id()?;
    let now = now_secs() as i64;
    let seq: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(seq), 0) + 1 FROM events WHERE project_id = ?1",
            [project_id],
            |row| row.get(0),
        )
        .map_err(|err| err.to_string())?;
    tx.execute(
        "INSERT INTO events (id, project_id, card_id, title, status, source, created_at, seq) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        rusqlite::params![id, project_id, card_id, title, status, source, now, seq],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

fn kanban_history_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<KanbanHistoryRow> {
    Ok(KanbanHistoryRow {
        id: row.get(0)?,
        card_id: row.get(1)?,
        title: row.get(2)?,
        status: row.get(3)?,
        source: row.get(4)?,
        created_at: row.get(5)?,
        seq: row.get(6)?,
    })
}

#[derive(Deserialize)]
struct KanbanHistoryQuery {
    before_seq: Option<i64>,
    after_seq: Option<i64>,
    at: Option<i64>,
    limit: Option<i64>,
}

async fn list_kanban_history(
    State(state): State<Arc<AppState>>,
    AxumPath(project_id): AxumPath<String>,
    Query(query): Query<KanbanHistoryQuery>,
) -> Response<Body> {
    let home = state.hermes_home.clone();
    let result = tokio::task::spawn_blocking(move || kanban_list_history(&home, &project_id, query)).await;
    kanban_json(result.unwrap_or_else(|_| Err("kanban task failed".to_string())))
}

fn kanban_list_history(
    home: &Path,
    project_id: &str,
    query: KanbanHistoryQuery,
) -> Result<serde_json::Value, String> {
    let conn = kanban_open(home)?;
    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM projects WHERE id = ?1",
            [project_id],
            |row| row.get(0),
        )
        .map_err(|err| err.to_string())?;
    if exists == 0 {
        return Err("project not found".to_string());
    }
    let limit = query.limit.unwrap_or(40).clamp(1, 100);
    let rows = if let Some(after_seq) = query.after_seq {
        let mut stmt = conn
            .prepare(
                "SELECT id, card_id, title, status, source, created_at, seq FROM events WHERE project_id = ?1 AND seq > ?2 ORDER BY seq ASC LIMIT ?3",
            )
            .map_err(|err| err.to_string())?;
        let mut page = stmt
            .query_map(rusqlite::params![project_id, after_seq, limit], kanban_history_row)
            .map_err(|err| err.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|err| err.to_string())?;
        page.reverse();
        page
    } else if let Some(at) = query.at {
        let mut stmt = conn
            .prepare(
                "SELECT id, card_id, title, status, source, created_at, seq FROM events WHERE project_id = ?1 AND created_at <= ?2 ORDER BY seq DESC LIMIT ?3",
            )
            .map_err(|err| err.to_string())?;
        stmt.query_map(rusqlite::params![project_id, at, limit], kanban_history_row)
            .map_err(|err| err.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|err| err.to_string())?
    } else if let Some(before_seq) = query.before_seq {
        let mut stmt = conn
            .prepare(
                "SELECT id, card_id, title, status, source, created_at, seq FROM events WHERE project_id = ?1 AND seq < ?2 ORDER BY seq DESC LIMIT ?3",
            )
            .map_err(|err| err.to_string())?;
        stmt.query_map(
            rusqlite::params![project_id, before_seq, limit],
            kanban_history_row,
        )
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?
    } else {
        let mut stmt = conn
            .prepare(
                "SELECT id, card_id, title, status, source, created_at, seq FROM events WHERE project_id = ?1 ORDER BY seq DESC LIMIT ?2",
            )
            .map_err(|err| err.to_string())?;
        stmt.query_map(rusqlite::params![project_id, limit], kanban_history_row)
            .map_err(|err| err.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|err| err.to_string())?
    };
    let (has_older, has_newer) = if let (Some(newest), Some(oldest)) = (rows.first(), rows.last()) {
        let newer: i64 = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM events WHERE project_id = ?1 AND seq > ?2)",
                rusqlite::params![project_id, newest.seq],
                |row| row.get(0),
            )
            .map_err(|err| err.to_string())?;
        let older: i64 = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM events WHERE project_id = ?1 AND seq < ?2)",
                rusqlite::params![project_id, oldest.seq],
                |row| row.get(0),
            )
            .map_err(|err| err.to_string())?;
        (older != 0, newer != 0)
    } else {
        (false, false)
    };
    let (oldest, newest): (Option<i64>, Option<i64>) = conn
        .query_row(
            "SELECT MIN(created_at), MAX(created_at) FROM events WHERE project_id = ?1",
            [project_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|err| err.to_string())?;
    Ok(serde_json::json!({
        "events": rows.iter().map(kanban_history_event).collect::<Vec<_>>(),
        "oldest": oldest,
        "newest": newest,
        "has_older": has_older,
        "has_newer": has_newer,
    }))
}

async fn get_kanban_project(
    State(state): State<Arc<AppState>>,
    AxumPath(project_id): AxumPath<String>,
) -> Response<Body> {
    let home = state.hermes_home.clone();
    let result = tokio::task::spawn_blocking(move || kanban_get_project(&home, &project_id)).await;
    kanban_json(result.unwrap_or_else(|_| Err("kanban task failed".to_string())))
}

async fn resolve_kanban_delegation(
    State(state): State<Arc<AppState>>,
    AxumPath(delegation_id): AxumPath<String>,
) -> Response<Body> {
    let result = kanban_resolve_delegation(&state, &delegation_id).await;
    kanban_json(result)
}

fn kanban_delegation_token(value: &str) -> Result<String, String> {
    let id = value.trim();
    if id.is_empty() {
        return Err("delegation id required".to_string());
    }
    if id.chars().count() > 128 {
        return Err("delegation id too long".to_string());
    }
    if !id.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | ':')) {
        return Err("delegation id invalid".to_string());
    }
    Ok(id.to_string())
}

struct KanbanApiSession {
    id: String,
    parent: String,
    source: String,
    ended_at: Option<f64>,
}

async fn kanban_resolve_delegation(state: &AppState, raw: &str) -> Result<serde_json::Value, String> {
    let token = kanban_delegation_token(raw)?;
    if let Some(link) = kanban_link_from_api(state, &token).await? {
        return Ok(link);
    }
    if kanban_runtime_token(&token)
        && let Some(spawn) = kanban_runtime_spawn(state, &token).await?
    {
        if !spawn.child.is_empty()
            && let Some(link) = kanban_link_from_api(state, &spawn.child).await?
        {
            return Ok(link);
        }
        if let Some(link) = kanban_link_from_api(state, &spawn.parent).await? {
            return Ok(link);
        }
    }
    if token.starts_with("deleg_")
        && let Some(row) = kanban_delegation_record(state, &token).await?
        && let Some(link) = kanban_link_from_delegation_record(state, &row).await?
    {
        return Ok(link);
    }
    Err("delegation not found".to_string())
}

async fn kanban_link_from_api(state: &AppState, session_id: &str) -> Result<Option<serde_json::Value>, String> {
    let Some(start) = kanban_api_session(state, session_id).await? else {
        return Ok(None);
    };
    let mut current = start;
    let mut child = String::new();
    let mut child_ended = None;
    let mut seen = HashSet::new();
    for _ in 0..8 {
        if !seen.insert(current.id.clone()) {
            break;
        }
        if current.source == "subagent" && child.is_empty() {
            child = current.id.clone();
            child_ended = current.ended_at;
        }
        if current.source != "subagent" || current.parent.is_empty() {
            return Ok(Some(kanban_delegation_payload(current.id, child, child_ended)));
        }
        match kanban_api_session(state, &current.parent).await? {
            Some(parent) => current = parent,
            None => return Ok(Some(kanban_delegation_payload(current.parent, child, child_ended))),
        }
    }
    Ok(Some(kanban_delegation_payload(current.id, child, child_ended)))
}

fn kanban_delegation_payload(session_id: String, child: String, child_ended: Option<f64>) -> serde_json::Value {
    let child = if child == session_id { String::new() } else { child };
    serde_json::json!({
        "session_id": session_id,
        "subagent_session_id": child,
        "subagent_running": !child.is_empty() && child_ended.is_none(),
    })
}

async fn kanban_api_session(state: &AppState, session_id: &str) -> Result<Option<KanbanApiSession>, String> {
    if session_id.is_empty() {
        return Ok(None);
    }
    let mut req = state.client.get(format!(
        "{}/api/sessions/{}",
        state.api_url.trim_end_matches('/'),
        path_segment(session_id)
    ));
    if let Some(key) = &state.api_key
        && !key.is_empty()
    {
        req = req.bearer_auth(key);
    }
    let resp = req.send().await.map_err(|err| err.to_string())?;
    if resp.status() == StatusCode::NOT_FOUND || resp.status() == StatusCode::METHOD_NOT_ALLOWED {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(format!("session detail request failed: {}", resp.status()));
    }
    let body = resp.json::<serde_json::Value>().await.map_err(|err| err.to_string())?;
    let session = body.get("session").unwrap_or(&body);
    let id = session.get("id").and_then(|value| value.as_str()).unwrap_or(session_id).to_string();
    let parent = session.get("parent_session_id").and_then(|value| value.as_str()).unwrap_or("").trim().to_string();
    let source = session.get("source").and_then(|value| value.as_str()).unwrap_or("").trim().to_string();
    let ended_at = session.get("ended_at").and_then(|value| value.as_f64()).filter(|value| *value > 0.0);
    Ok(Some(KanbanApiSession { id, parent, source, ended_at }))
}

struct KanbanRuntimeSpawn {
    parent: String,
    child: String,
}

fn kanban_runtime_token(token: &str) -> bool {
    token.starts_with("sa-") || token.starts_with("deleg_")
}

async fn kanban_runtime_spawn(state: &AppState, token: &str) -> Result<Option<KanbanRuntimeSpawn>, String> {
    let home = state.hermes_home.clone();
    let token = token.to_string();
    tokio::task::spawn_blocking(move || kanban_runtime_spawn_blocking(&home, &token))
        .await
        .unwrap_or_else(|_| Err("kanban task failed".to_string()))
}

fn kanban_runtime_spawn_blocking(home: &Path, token: &str) -> Result<Option<KanbanRuntimeSpawn>, String> {
    if token.contains('"') {
        return Ok(None);
    }
    let db_path = home.join("state.db");
    if !db_path.exists() {
        return Ok(None);
    }
    let conn = rusqlite::Connection::open_with_flags(&db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|err| err.to_string())?;
    conn.busy_timeout(Duration::from_secs(2)).map_err(|err| err.to_string())?;
    let fts = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'",
            [],
            |_| Ok(()),
        )
        .optional()
        .map_err(|err| err.to_string())?;
    let indexed = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_sessions_parent'",
            [],
            |_| Ok(()),
        )
        .optional()
        .map_err(|err| err.to_string())?;
    if fts.is_none()
        || indexed.is_none()
        || !sqlite_table_has_columns(&conn, "messages", &["session_id", "content", "tool_name", "timestamp"])
            .map_err(|err| err.to_string())?
        || !sqlite_table_has_columns(&conn, "sessions", &["id", "source", "parent_session_id", "started_at"])
            .map_err(|err| err.to_string())?
    {
        return Ok(None);
    }
    let mut stmt = conn
        .prepare(
            "SELECT m.session_id, m.timestamp, m.content
             FROM messages_fts f
             JOIN messages m ON m.rowid = f.rowid
             WHERE messages_fts MATCH ?1 AND m.tool_name = 'delegate_task'
             ORDER BY m.timestamp ASC
             LIMIT 8",
        )
        .map_err(|err| err.to_string())?;
    let rows = stmt
        .query_map([format!("\"{token}\"")], |row| {
            Ok((
                row.get::<_, Option<String>>(0)?,
                row.get::<_, Option<f64>>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })
        .map_err(|err| err.to_string())?;
    let mut spawn: Option<(String, f64, usize, usize)> = None;
    for row in rows {
        let (session_id, timestamp, content) = row.map_err(|err| err.to_string())?;
        let Some(session_id) = session_id.filter(|value| !value.is_empty()) else {
            continue;
        };
        let Some(timestamp) = timestamp else {
            continue;
        };
        let Some((index, count)) = kanban_spawn_index(content.as_deref().unwrap_or(""), token) else {
            continue;
        };
        if spawn.as_ref().is_none_or(|(_, at, _, _)| timestamp < *at) {
            spawn = Some((session_id, timestamp, index, count));
        }
    }
    let Some((parent, at, index, count)) = spawn else {
        return kanban_runtime_mention(&conn, token);
    };
    let mut kids = conn
        .prepare(
            "SELECT id, started_at
             FROM sessions INDEXED BY idx_sessions_parent
             WHERE parent_session_id = ?1
               AND source = 'subagent'
               AND started_at BETWEEN ?2 AND ?3
             ORDER BY started_at ASC",
        )
        .map_err(|err| err.to_string())?;
    let kids = kids
        .query_map(rusqlite::params![parent, at - 5.0, at + 5.0], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, f64>(1)?))
        })
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?;
    let found = KanbanRuntimeSpawn {
        parent,
        child: kanban_pick_spawn_child(&kids, at, index, count),
    };
    if !found.child.is_empty() {
        return Ok(Some(found));
    }
    kanban_runtime_mention(&conn, token).map(|mention| mention.or(Some(found)))
}

fn kanban_runtime_mention(
    conn: &rusqlite::Connection,
    token: &str,
) -> Result<Option<KanbanRuntimeSpawn>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT DISTINCT m.session_id
             FROM messages_fts f
             JOIN messages m ON m.rowid = f.rowid
             WHERE messages_fts MATCH ?1
             LIMIT 40",
        )
        .map_err(|err| err.to_string())?;
    let ids = stmt
        .query_map([format!("\"{token}\"")], |row| row.get::<_, String>(0))
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?;
    let mut children = Vec::new();
    let mut roots = Vec::new();
    for id in ids {
        let row = conn
            .query_row(
                "SELECT source, parent_session_id FROM sessions WHERE id = ?1",
                [&id],
                |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, Option<String>>(1)?)),
            )
            .optional()
            .map_err(|err| err.to_string())?;
        let Some((source, parent)) = row else {
            continue;
        };
        if source.as_deref() == Some("subagent") {
            if let Some(parent) = parent.filter(|value| !value.is_empty())
                && !children.iter().any(|(child, _)| child == &id)
            {
                children.push((id, parent));
            }
        } else if !roots.contains(&id) {
            roots.push(id);
        }
    }
    if children.len() == 1 {
        let (child, parent) = children.remove(0);
        return Ok(Some(KanbanRuntimeSpawn { parent, child }));
    }
    if children.is_empty() && roots.len() == 1 {
        return Ok(Some(KanbanRuntimeSpawn {
            parent: roots.remove(0),
            child: String::new(),
        }));
    }
    Ok(None)
}

fn kanban_spawn_index(content: &str, token: &str) -> Option<(usize, usize)> {
    let value: serde_json::Value = serde_json::from_str(content).ok()?;
    let ids = value.get("subagent_ids").and_then(|item| item.as_array());
    if let Some(ids) = ids
        && let Some(index) = ids.iter().position(|item| item.as_str() == Some(token))
    {
        return Some((index, ids.len()));
    }
    if value.get("delegation_id").and_then(|item| item.as_str()) == Some(token) {
        return Some((0, ids.map(|items| items.len()).unwrap_or(1).max(1)));
    }
    None
}

fn kanban_pick_spawn_child(kids: &[(String, f64)], at: f64, index: usize, count: usize) -> String {
    if kids.len() == 1 {
        return kids[0].0.clone();
    }
    if count == kids.len() && index < kids.len() {
        return kids[index].0.clone();
    }
    let mut ranked: Vec<_> = kids.iter().collect();
    ranked.sort_by(|left, right| {
        (left.1 - at)
            .abs()
            .partial_cmp(&(right.1 - at).abs())
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    if ranked.len() >= 2 && (ranked[1].1 - at).abs() - (ranked[0].1 - at).abs() < 1.0 {
        return String::new();
    }
    ranked.first().map(|kid| kid.0.clone()).unwrap_or_default()
}

struct KanbanDelegationRecord {
    parent: String,
    origin_ui: String,
    origin: String,
    blob: String,
}

async fn kanban_delegation_record(state: &AppState, token: &str) -> Result<Option<KanbanDelegationRecord>, String> {
    let home = state.hermes_home.clone();
    let token = token.to_string();
    tokio::task::spawn_blocking(move || kanban_delegation_record_blocking(&home, &token))
        .await
        .unwrap_or_else(|_| Err("kanban task failed".to_string()))
}

fn kanban_delegation_record_blocking(home: &Path, token: &str) -> Result<Option<KanbanDelegationRecord>, String> {
    let db_path = home.join("state.db");
    if !db_path.exists() {
        return Ok(None);
    }
    let conn = rusqlite::Connection::open_with_flags(
        db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|err| err.to_string())?;
    conn.busy_timeout(Duration::from_secs(2)).ok();
    if !sqlite_table_has_columns(&conn, "async_delegations", &["delegation_id"]).unwrap_or(false) {
        return Ok(None);
    }
    let column = |name: &str| {
        if sqlite_table_has_columns(&conn, "async_delegations", &[name]).unwrap_or(false) {
            format!("COALESCE({name}, '')")
        } else {
            "''".to_string()
        }
    };
    let sql = format!(
        "SELECT {}, {}, {}, {} || {} FROM async_delegations WHERE delegation_id = ?1",
        column("parent_session_id"),
        column("origin_ui_session_id"),
        column("origin_session_id"),
        column("task_json"),
        column("result_json"),
    );
    match conn.query_row(&sql, [token], |row| {
        Ok(KanbanDelegationRecord {
            parent: row.get(0)?,
            origin_ui: row.get(1)?,
            origin: row.get(2)?,
            blob: row.get(3)?,
        })
    }) {
        Ok(row) => Ok(Some(row)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(err) => Err(err.to_string()),
    }
}

async fn kanban_link_from_delegation_record(
    state: &AppState,
    row: &KanbanDelegationRecord,
) -> Result<Option<serde_json::Value>, String> {
    let mut start = String::new();
    for candidate in [&row.origin_ui, &row.origin, &row.parent] {
        if candidate.is_empty() {
            continue;
        }
        if kanban_api_session(state, candidate).await?.is_some() {
            start = candidate.to_string();
            break;
        }
    }
    if start.is_empty() {
        return Ok(None);
    }
    let Some(link) = kanban_link_from_api(state, &start).await? else {
        return Ok(None);
    };
    let main = link.get("session_id").and_then(|value| value.as_str()).unwrap_or("").to_string();
    for candidate in kanban_blob_session_ids(&row.blob) {
        let Some(session) = kanban_api_session(state, &candidate).await? else {
            continue;
        };
        if session.source != "subagent" {
            continue;
        }
        let Some(child_link) = kanban_link_from_api(state, &session.id).await? else {
            continue;
        };
        let child = child_link.get("subagent_session_id").and_then(|value| value.as_str()).unwrap_or("");
        if child_link.get("session_id").and_then(|value| value.as_str()) == Some(main.as_str()) && !child.is_empty() {
            return Ok(Some(child_link));
        }
    }
    Ok(Some(link))
}

fn kanban_blob_session_ids(blob: &str) -> Vec<String> {
    let mut ids = Vec::new();
    for part in blob.split(|ch: char| !ch.is_ascii_alphanumeric() && !matches!(ch, '-' | '_' | '.' | ':')) {
        if part.len() < 4 || part.len() > 128 || ids.contains(&part.to_string()) {
            continue;
        }
        ids.push(part.to_string());
        if ids.len() == 8 {
            break;
        }
    }
    ids
}
