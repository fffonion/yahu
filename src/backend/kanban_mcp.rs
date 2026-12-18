const KANBAN_MCP_VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];

async fn kanban_mcp_http(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response<Body> {
    let request: serde_json::Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => return kanban_mcp_error(serde_json::Value::Null, -32700, "parse error"),
    };
    let id = request.get("id").cloned().unwrap_or(serde_json::Value::Null);
    let method = request.get("method").and_then(|value| value.as_str()).unwrap_or("");
    if method == "initialize" {
        return Json(serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": "2025-06-18",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "yahu-kanban", "version": "0.1.0"}
            }
        }))
        .into_response();
    }
    if !kanban_mcp_version_ok(&headers) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    if method == "tools/list" {
        return Json(serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {"tools": kanban_mcp_tools()}
        }))
        .into_response();
    }
    if method == "notifications/initialized" {
        return StatusCode::ACCEPTED.into_response();
    }
    if method == "tools/call" {
        return kanban_mcp_call(state, id, &request).await;
    }
    kanban_mcp_error(id, -32601, "method not found")
}

async fn kanban_mcp_call(
    state: Arc<AppState>,
    id: serde_json::Value,
    request: &serde_json::Value,
) -> Response<Body> {
    let name = request
        .pointer("/params/name")
        .and_then(|value| value.as_str())
        .unwrap_or("");
    let arguments = request
        .pointer("/params/arguments")
        .cloned()
        .unwrap_or_else(|| serde_json::json!({}));
    if !["kanban_list", "kanban_read", "kanban_edit", "kanban_create"].contains(&name) {
        return kanban_mcp_error(id, -32602, "unknown tool");
    }
    if name == "kanban_edit"
        && arguments
            .get("action")
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .eq_ignore_ascii_case("delete")
    {
        return kanban_mcp_error(id, -32602, "delete is not allowed");
    }
    let tool = name.to_string();
    let home = state.hermes_home.clone();
    let result = tokio::task::spawn_blocking(move || match tool.as_str() {
        "kanban_list" => kanban_mcp_list(&home, &arguments),
        "kanban_read" => kanban_mcp_read(&home, &arguments),
        "kanban_edit" => kanban_mcp_edit(&home, &arguments),
        "kanban_create" => kanban_mcp_create(&home, &arguments),
        _ => Err("not implemented".to_string()),
    })
    .await;
    match result {
        Ok(Ok(mut value)) => {
            kanban_publish(&state.kanban_events, &kanban_take_live(&mut value));
            kanban_mcp_result(id, value)
        }
        Ok(Err(message)) => kanban_mcp_error(id, -32602, &message),
        Err(_) => kanban_mcp_error(id, -32603, "kanban task failed"),
    }
}

fn kanban_mcp_list(home: &Path, args: &serde_json::Value) -> Result<serde_json::Value, String> {
    let project_id = args
        .get("kanban_id")
        .and_then(|value| value.as_str())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "kanban_id required".to_string())?;
    let status_values = args
        .get("statuses")
        .and_then(|value| value.as_array())
        .ok_or_else(|| "statuses required".to_string())?;
    if status_values.is_empty() {
        return Err("statuses required".to_string());
    }
    let mut statuses = Vec::new();
    for value in status_values {
        let status = value
            .as_str()
            .ok_or_else(|| "unknown status".to_string())?;
        kanban_require_status(status)?;
        if !statuses.iter().any(|existing: &String| existing == status) {
            statuses.push(status.to_string());
        }
    }
    let limit = match args.get("limit") {
        None => 10usize,
        Some(value) => {
            let limit = value
                .as_u64()
                .ok_or_else(|| "limit must be at most 100".to_string())?;
            if limit > 100 {
                return Err("limit must be at most 100".to_string());
            }
            if limit < 1 {
                return Err("limit must be at least 1".to_string());
            }
            limit as usize
        }
    };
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
    let mut stmt = conn
        .prepare(
            "SELECT id, title, tags_json, status, position, updated_at, sa_id, priority FROM cards WHERE project_id = ?1",
        )
        .map_err(|err| err.to_string())?;
    let mut cards = stmt
        .query_map([project_id], |row| {
            let tags_json: String = row.get(2)?;
            let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                tags,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, i64>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, i64>(7)?,
            ))
        })
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?;
    drop(stmt);
    cards.retain(|card| statuses.iter().any(|status| status == &card.3));
    cards.sort_by(|left, right| {
        let left_column = KANBAN_STATUSES
            .iter()
            .position(|status| *status == left.3)
            .unwrap_or(usize::MAX);
        let right_column = KANBAN_STATUSES
            .iter()
            .position(|status| *status == right.3)
            .unwrap_or(usize::MAX);
        left_column
            .cmp(&right_column)
            .then(left.7.cmp(&right.7))
            .then(left.4.cmp(&right.4))
            .then(left.0.cmp(&right.0))
    });
    cards.truncate(limit);
    let cards = cards
        .into_iter()
        .map(|(id, title, tags, status, _position, updated_at, sa_id, priority)| {
            serde_json::json!({
                "id": id,
                "title": title,
                "tags": tags,
                "status": status,
                "updated_at": updated_at,
                "sa_id": sa_id,
                "priority": priority
            })
        })
        .collect::<Vec<_>>();
    Ok(serde_json::json!({"cards": cards}))
}

fn kanban_mcp_read(home: &Path, args: &serde_json::Value) -> Result<serde_json::Value, String> {
    let ids = args
        .get("ids")
        .and_then(|value| value.as_array())
        .ok_or_else(|| "ids required".to_string())?;
    if ids.is_empty() || ids.len() > 50 {
        return Err("ids must contain 1 to 50 cards".to_string());
    }
    let conn = kanban_open(home)?;
    let mut cards = Vec::with_capacity(ids.len());
    for value in ids {
        let id = value
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| "invalid id".to_string())?;
        let row: (String, String, String, String, String, String, i64, Option<String>, i64) = conn
            .query_row(
                "SELECT id, project_id, title, body, tags_json, status, updated_at, sa_id, priority FROM cards WHERE id = ?1",
                [id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                        row.get(8)?,
                    ))
                },
            )
            .map_err(|_| "card not found".to_string())?;
        let tags: Vec<String> = serde_json::from_str(&row.4).unwrap_or_default();
        cards.push(serde_json::json!({
            "id": row.0,
            "project_id": row.1,
            "title": row.2,
            "body": row.3,
            "tags": tags,
            "status": row.5,
            "updated_at": row.6,
            "sa_id": row.7,
            "priority": row.8
        }));
    }
    Ok(serde_json::json!({"cards": cards}))
}

fn kanban_mcp_edit(home: &Path, args: &serde_json::Value) -> Result<serde_json::Value, String> {
    if args.get("action").and_then(|value| value.as_str()).is_some_and(|action| {
        action.eq_ignore_ascii_case("delete")
            || action.eq_ignore_ascii_case("archive")
            || action.eq_ignore_ascii_case("remove")
    }) || ["delete", "archive", "remove"]
        .iter()
        .any(|key| args.get(*key).is_some())
    {
        return Err("delete is not allowed".to_string());
    }
    if args.get("action").is_some() || args.get("project").is_some() || args.get("card").is_some() {
        return Err("unknown action".to_string());
    }
    let updates = args
        .get("cards")
        .and_then(|value| value.as_array())
        .ok_or_else(|| "cards required".to_string())?;
    if updates.is_empty() || updates.len() > 50 {
        return Err("cards must contain 1 to 50 updates".to_string());
    }
    let mut conn = kanban_open(home)?;
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| err.to_string())?;
    let mut cards = Vec::with_capacity(updates.len());
    let mut live = Vec::new();
    let mut alerts = Vec::new();
    let mut board_cards: HashMap<String, Vec<serde_json::Value>> = HashMap::new();
    let mut board_statuses: HashMap<String, HashSet<String>> = HashMap::new();
    for update in updates {
        let id = update
            .get("id")
            .and_then(|value| value.as_str())
            .filter(|id| !id.is_empty())
            .ok_or_else(|| "card id required".to_string())?;
        let (project_id, old_status, old_title, old_body, old_tags_json, old_sa_id, old_priority): (
            String,
            String,
            String,
            String,
            String,
            Option<String>,
            i64,
        ) = tx
            .query_row(
                "SELECT project_id, status, title, body, tags_json, sa_id, priority FROM cards WHERE id = ?1",
                [id],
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
        let title = match update.get("title") {
            Some(value) => kanban_normalize_title(
                value.as_str().ok_or_else(|| "title required".to_string())?,
            )?,
            None => old_title.clone(),
        };
        let body = match update.get("body") {
            Some(value) => kanban_normalize_body(
                value.as_str().ok_or_else(|| "invalid body".to_string())?,
            )?,
            None => old_body.clone(),
        };
        let tags = match update.get("tags") {
            Some(value) => kanban_normalize_tags(value)?,
            None => serde_json::from_str(&old_tags_json).unwrap_or_default(),
        };
        let status = match update.get("status") {
            Some(value) => {
                let status = value
                    .as_str()
                    .ok_or_else(|| "unknown status".to_string())?;
                kanban_require_status(status)?;
                status.to_string()
            }
            None => old_status.clone(),
        };
        let sa_id = match update.get("sa_id") {
            Some(value) => Some(kanban_normalize_sa_id(
                value.as_str().ok_or_else(|| "sa_id required".to_string())?,
            )?),
            None => old_sa_id.clone(),
        };
        let priority = match update.get("priority") {
            Some(value) => kanban_normalize_priority(value)?,
            None => old_priority,
        };
        if status != old_status && kanban_status_needs_sa_id(&status) && update.get("sa_id").is_none()
        {
            return Err("sa_id required".to_string());
        }
        let now = now_secs() as i64;
        let tags_json = serde_json::to_string(&tags).map_err(|err| err.to_string())?;
        tx.execute(
            "UPDATE cards SET title = ?1, body = ?2, tags_json = ?3, sa_id = ?4, priority = ?5, updated_at = ?6 WHERE id = ?7",
            rusqlite::params![title, body, tags_json, sa_id, priority, now, id],
        )
        .map_err(|err| err.to_string())?;
        if status != old_status {
            tx.execute(
                "UPDATE cards SET status = ?1, position = ?2, updated_at = ?3 WHERE id = ?4",
                rusqlite::params![status, i64::MAX, now, id],
            )
            .map_err(|err| err.to_string())?;
            kanban_renumber(&tx, &project_id, &old_status)?;
            kanban_renumber(&tx, &project_id, &status)?;
        }
        let card = kanban_card_json(&tx, id)?;
        cards.push(serde_json::json!({
            "id": id,
            "project_id": project_id,
            "title": title,
            "body": body,
            "tags": tags,
            "status": status,
            "updated_at": now,
            "sa_id": sa_id,
            "priority": priority
        }));
        let changed = title != old_title
            || body != old_body
            || tags_json != old_tags_json
            || status != old_status
            || sa_id != old_sa_id
            || priority != old_priority;
        if changed {
            kanban_record_event(&tx, &project_id, id, &title, &status, Some("Agent"))?;
            board_cards
                .entry(project_id.clone())
                .or_default()
                .push(card);
            let affected = board_statuses.entry(project_id.clone()).or_default();
            affected.insert(status.clone());
            if status != old_status {
                affected.insert(old_status.clone());
            }
        }
        if status != old_status {
            let project_name = kanban_project_name(&tx, &project_id);
            if let Some(alert) = kanban_alert_event(&project_id, &project_name, id, &title, &status) {
                alerts.push(alert);
            }
        }
    }
    for (project_id, changed_cards) in board_cards {
        let statuses = board_statuses
            .get(&project_id)
            .map(|values| values.iter().cloned().collect::<Vec<_>>())
            .unwrap_or_default();
        let columns = kanban_columns_event(&tx, &project_id, &statuses)?;
        live.push(kanban_board_delta_event(
            &project_id,
            changed_cards,
            Vec::new(),
            columns,
        ));
    }
    live.extend(alerts);
    tx.commit().map_err(|err| err.to_string())?;
    Ok(serde_json::json!({"cards": cards, "_live": live}))
}

fn kanban_mcp_create(home: &Path, args: &serde_json::Value) -> Result<serde_json::Value, String> {
    let project_id = args
        .get("kanban_id")
        .and_then(|value| value.as_str())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "kanban_id required".to_string())?;
    let values = args
        .get("cards")
        .and_then(|value| value.as_array())
        .ok_or_else(|| "cards required".to_string())?;
    if values.is_empty() || values.len() > 50 {
        return Err("cards must contain 1 to 50 creates".to_string());
    }
    let mut drafts = Vec::with_capacity(values.len());
    for value in values {
        let title = kanban_normalize_title(
            value
                .get("title")
                .and_then(|item| item.as_str())
                .ok_or_else(|| "title required".to_string())?,
        )?;
        let body = kanban_normalize_body(
            value.get("body").and_then(|item| item.as_str()).unwrap_or(""),
        )?;
        let tags = match value.get("tags") {
            Some(item) => kanban_normalize_tags(item)?,
            None => Vec::new(),
        };
        let status = value
            .get("status")
            .and_then(|item| item.as_str())
            .unwrap_or("todo")
            .to_string();
        kanban_require_status(&status)?;
        let sa_id = match value.get("sa_id") {
            Some(item) => Some(kanban_normalize_sa_id(
                item.as_str().ok_or_else(|| "sa_id required".to_string())?,
            )?),
            None => None,
        };
        if kanban_status_needs_sa_id(&status) && sa_id.is_none() {
            return Err("sa_id required".to_string());
        }
        drafts.push(KanbanCardDraft {
            title,
            body,
            status,
            tags,
            sa_id,
            priority: match value.get("priority") {
                Some(item) => kanban_normalize_priority(item)?,
                None => 0,
            },
        });
    }
    let cards = kanban_create_cards(home, project_id, &drafts, Some("Agent"))?;
    let metadata_conn = kanban_open(home).ok();
    let name = metadata_conn
        .as_ref()
        .map(|conn| kanban_project_name(conn, project_id))
        .unwrap_or_default();
    let statuses = cards
        .iter()
        .filter_map(|card| card["status"].as_str().map(str::to_string))
        .collect::<HashSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    let columns = metadata_conn
        .as_ref()
        .and_then(|conn| kanban_columns_event(conn, project_id, &statuses).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    let mut live = vec![kanban_board_delta_event(
        project_id,
        cards.clone(),
        Vec::new(),
        columns,
    )];
    for card in &cards {
        if let Some(alert) = kanban_alert_event(
            project_id,
            &name,
            card["id"].as_str().unwrap_or(""),
            card["title"].as_str().unwrap_or(""),
            card["status"].as_str().unwrap_or(""),
        ) {
            live.push(alert);
        }
    }
    Ok(serde_json::json!({ "cards": cards, "_live": live }))
}

fn kanban_mcp_result(id: serde_json::Value, value: serde_json::Value) -> Response<Body> {
    Json(serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": {
            "content": [{"type": "text", "text": value.to_string()}],
            "isError": false
        }
    }))
    .into_response()
}

fn kanban_mcp_version_ok(headers: &HeaderMap) -> bool {
    headers
        .get("mcp-protocol-version")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|version| KANBAN_MCP_VERSIONS.contains(&version))
}

fn kanban_mcp_tools() -> serde_json::Value {
    serde_json::json!([
        {
            "name": "kanban_list",
            "description": "List cards for one kanban id.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "kanban_id": {"type": "string", "description": "Required kanban id."},
                    "statuses": {
                        "type": "array",
                        "items": {"type": "string", "enum": ["todo", "in_progress", "in_review", "done", "escalated", "cancelled"]},
                        "description": "Required statuses to include."
                    },
                    "limit": {"type": "integer", "minimum": 1, "maximum": 100, "description": "Maximum cards. Defaults to 10."}
                },
                "required": ["kanban_id", "statuses"]
            }
        },
        {
            "name": "kanban_read",
            "description": "Read one or more cards.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ids": {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": 50, "description": "Card identifiers to read."}
                },
                "required": ["ids"]
            }
        },
        {
            "name": "kanban_edit",
            "description": "Update cards by id. New cards use create.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "cards": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 50,
                        "description": "Updates for existing cards. Each needs id.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": {"type": "string", "description": "Required existing card id."},
                                "title": {"type": "string", "minLength": 1, "maxLength": 200, "description": "Optional. Max 200 characters."},
                                "body": {"type": "string", "maxLength": 20000, "description": "Optional. Max 20000 characters."},
                                "tags": {"type": "array", "maxItems": 12, "items": {"type": "string", "minLength": 1, "maxLength": 32}, "description": "Max 12 tags. Each max 32."},
                                "status": {"type": "string", "enum": ["todo", "in_progress", "in_review", "done", "escalated", "cancelled"], "description": "in_progress or in_review requires sa_id."},
                                "sa_id": {"type": "string", "minLength": 1, "maxLength": 200, "description": "Required for in_progress or in_review."},
                                "priority": {"type": "integer", "description": "Integer. Lower number appears first."}
                            },
                            "required": ["id"],
                            "if": {
                                "properties": {"status": {"enum": ["in_progress", "in_review"]}},
                                "required": ["status"]
                            },
                            "then": {"required": ["sa_id"]}
                        }
                    }
                },
                "required": ["cards"]
            }
        },
        {
            "name": "kanban_create",
            "description": "Create cards in one kanban.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "kanban_id": {"type": "string", "description": "Required kanban id."},
                    "cards": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 50,
                        "description": "Cards to create.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "title": {"type": "string", "minLength": 1, "maxLength": 200, "description": "Required. Max 200 characters."},
                                "body": {"type": "string", "maxLength": 20000, "description": "Max 20000 characters."},
                                "tags": {"type": "array", "maxItems": 12, "items": {"type": "string", "minLength": 1, "maxLength": 32}, "description": "Max 12 tags. Each max 32."},
                                "status": {"type": "string", "enum": ["todo", "in_progress", "in_review", "done", "escalated", "cancelled"], "description": "Defaults to todo. in_progress or in_review needs sa_id."},
                                "sa_id": {"type": "string", "minLength": 1, "maxLength": 200, "description": "Required for in_progress or in_review."},
                                "priority": {"type": "integer", "description": "Integer. Defaults to 0. Lower first."}
                            },
                            "required": ["title"],
                            "if": {
                                "properties": {"status": {"enum": ["in_progress", "in_review"]}},
                                "required": ["status"]
                            },
                            "then": {"required": ["sa_id"]}
                        }
                    }
                },
                "required": ["kanban_id", "cards"]
            }
        }
    ])
}

fn kanban_mcp_error(id: serde_json::Value, code: i32, message: &str) -> Response<Body> {
    Json(serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {"code": code, "message": message}
    }))
    .into_response()
}

const KANBAN_MCP_ADDR: &str = "127.0.0.1:9643";

fn kanban_mcp_router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/mcp", post(kanban_mcp_http))
        .with_state(state)
}

async fn kanban_mcp_bind(addr: std::net::SocketAddr) -> anyhow::Result<TcpListener> {
    TcpListener::bind(addr).await.map_err(|err| {
        anyhow::anyhow!(
            "kanban MCP port {} is already in use: {err}",
            addr.port()
        )
    })
}
