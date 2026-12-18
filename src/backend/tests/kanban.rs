    async fn kanban_response_json(response: Response<Body>) -> serde_json::Value {
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let body: serde_json::Value =
            serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }

    fn kanban_column_titles(board: &serde_json::Value, status: &str) -> Vec<String> {
        board["columns"]
            .as_array()
            .expect("board columns")
            .iter()
            .find(|column| column["status"] == status)
            .unwrap_or_else(|| panic!("missing column {status}"))["cards"]
            .as_array()
            .expect("column cards")
            .iter()
            .map(|card| card["title"].as_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn kanban_board_delta_events_include_only_incremental_changes_and_reach_global_watchers() {
        let card = serde_json::json!({"id": "new", "title": "Created", "status": "todo"});
        let event = kanban_board_delta_event(
            "alpha",
            vec![card.clone()],
            vec!["gone".to_string()],
            serde_json::json!({"todo": ["new", "keep"]}),
        );
        assert_eq!(event["cards"], serde_json::json!([card]));
        assert_eq!(event["removed_ids"], serde_json::json!(["gone"]));
        assert_eq!(event["columns"]["todo"], serde_json::json!(["new", "keep"]));
        assert_eq!(kanban_frame_for(&event, "").unwrap().0, "board");
        assert_eq!(kanban_frame_for(&event, "alpha").unwrap().0, "board");
        assert!(kanban_frame_for(&event, "beta").is_none());
    }

    #[test]
    fn kanban_live_frames_keep_board_updates_on_the_watched_project() {
        let board = kanban_board_event("alpha");
        let other = kanban_board_event("beta");
        let done = [
            kanban_board_delta_event("beta", Vec::new(), Vec::new(), serde_json::json!({})),
            kanban_alert_event("beta", "Ops", "card-1", "Ship it", "done").unwrap(),
        ];
        let escalated = kanban_alert_event("gamma", "Ops", "card-2", "Blocked", "escalated").unwrap();
        let same = kanban_board_event("alpha");
        assert_eq!(kanban_frame_for(&board, "alpha").unwrap().0, "board");
        assert!(kanban_frame_for(&other, "alpha").is_none());
        assert_eq!(done.len(), 2);
        assert_eq!(kanban_frame_for(&done[1], "alpha").unwrap().0, "alert");
        assert_eq!(kanban_frame_for(&escalated, "alpha").unwrap().0, "alert");
        assert!(kanban_frame_for(&same, "beta").is_none());
    }

    #[tokio::test]
    async fn card_mutations_publish_incremental_board_deltas() {
        let temp = tempfile::tempdir().unwrap();
        let mut app_state = test_app_state(String::new(), temp.path());
        let (kanban_events, _) = broadcast::channel::<String>(16);
        app_state.kanban_events = kanban_events;
        let state = Arc::new(app_state);
        let project = kanban_response_json(
            create_kanban_project(State(state.clone()), Json(serde_json::json!({"name": "Deltas"}))).await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap().to_string();
        let mut events = state.kanban_events.subscribe();

        let created = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "Original", "body": "details"})),
            )
            .await,
        )
        .await;
        let card_id = created["id"].as_str().unwrap().to_string();
        let create_delta: serde_json::Value = serde_json::from_str(&events.try_recv().unwrap()).unwrap();
        assert_eq!(create_delta["cards"][0]["id"], card_id);
        assert_eq!(create_delta["cards"][0]["body"], "details");
        assert_eq!(create_delta["columns"]["todo"], serde_json::json!([card_id]));

        let _patched = kanban_response_json(
            patch_kanban_card(
                State(state.clone()),
                AxumPath(card_id.clone()),
                Json(serde_json::json!({"title": "Updated", "status": "done"})),
            )
            .await,
        )
        .await;
        let patch_delta: serde_json::Value = serde_json::from_str(&events.try_recv().unwrap()).unwrap();
        assert_eq!(patch_delta["cards"][0]["title"], "Updated");
        assert_eq!(patch_delta["cards"][0]["status"], "done");
        assert_eq!(patch_delta["columns"]["todo"], serde_json::json!([]));
        assert_eq!(patch_delta["columns"]["done"], serde_json::json!([card_id]));
        let alert: serde_json::Value = serde_json::from_str(&events.try_recv().unwrap()).unwrap();
        assert_eq!(alert["kind"], "alert");

        let _deleted = kanban_response_json(
            delete_kanban_card(State(state), AxumPath(card_id.clone())).await,
        )
        .await;
        let delete_delta: serde_json::Value = serde_json::from_str(&events.try_recv().unwrap()).unwrap();
        assert_eq!(delete_delta["removed_ids"], serde_json::json!([card_id]));
        assert_eq!(delete_delta["columns"]["done"], serde_json::json!([]));
    }

    #[tokio::test]
    async fn kanban_projects_isolate_their_cards() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));

        let alpha = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Alpha"})),
            )
            .await,
        )
        .await;
        let beta = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Beta"})),
            )
            .await,
        )
        .await;
        let alpha_id = alpha["id"].as_str().unwrap().to_string();
        let beta_id = beta["id"].as_str().unwrap().to_string();
        assert_ne!(alpha_id, beta_id);

        let card = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(alpha_id.clone()),
                Json(serde_json::json!({"title": "Only alpha"})),
            )
            .await,
        )
        .await;
        assert_eq!(card["project_id"], alpha_id);
        assert_eq!(card["status"], "todo");

        let alpha_board = kanban_response_json(
            get_kanban_project(State(state.clone()), AxumPath(alpha_id)).await,
        )
        .await;
        let beta_board =
            kanban_response_json(get_kanban_project(State(state), AxumPath(beta_id)).await).await;

        assert_eq!(
            kanban_column_titles(&alpha_board, "todo"),
            vec!["Only alpha".to_string()]
        );
        assert!(kanban_column_titles(&beta_board, "todo").is_empty());
        assert!(!beta_board.to_string().contains("Only alpha"));
    }

    #[tokio::test]
    async fn kanban_card_ids_use_a_project_prefix_and_sequence() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("yahu");
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("kanban.db");
        {
            let conn = rusqlite::Connection::open(&db).unwrap();
            conn.execute_batch(
                "CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
                 CREATE TABLE cards (
                    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
                    tags_json TEXT NOT NULL, status TEXT NOT NULL, position INTEGER NOT NULL,
                    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE events (
                    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, card_id TEXT NOT NULL, title TEXT NOT NULL,
                    status TEXT NOT NULL, source TEXT, created_at INTEGER NOT NULL, seq INTEGER NOT NULL
                 );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO projects (id, name, created_at) VALUES ('proj-old', 'Old', 1)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO cards (id, project_id, title, body, tags_json, status, position, created_at, updated_at) VALUES ('long-card-one', 'proj-old', 'First', '', '[]', 'todo', 0, 10, 10)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO cards (id, project_id, title, body, tags_json, status, position, created_at, updated_at) VALUES ('long-card-two', 'proj-old', 'Second', '', '[]', 'todo', 1, 20, 20)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO events (id, project_id, card_id, title, status, source, created_at, seq) VALUES ('evt-1', 'proj-old', 'long-card-one', 'First', 'todo', NULL, 10, 1)",
                [],
            )
            .unwrap();
        }

        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let board = kanban_response_json(
            get_kanban_project(State(state.clone()), AxumPath("proj-old".to_string())).await,
        )
        .await;
        assert_eq!(
            kanban_column_titles(&board, "todo"),
            vec!["First".to_string(), "Second".to_string()]
        );
        let ids: Vec<String> = board["columns"]
            .as_array()
            .unwrap()
            .iter()
            .find(|column| column["status"] == "todo")
            .unwrap()["cards"]
            .as_array()
            .unwrap()
            .iter()
            .map(|card| card["id"].as_str().unwrap().to_string())
            .collect();
        let prefix = ids[0].split('-').next().unwrap().to_string();
        assert_eq!(prefix.len(), 3);
        assert!(prefix.chars().all(|ch| ch.is_ascii_uppercase()));
        assert_eq!(ids, vec![format!("{prefix}-1"), format!("{prefix}-2")]);
        let event_card: String = rusqlite::Connection::open(&db)
            .unwrap()
            .query_row("SELECT card_id FROM events WHERE id = 'evt-1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(event_card, format!("{prefix}-1"));

        rusqlite::Connection::open(&db)
            .unwrap()
            .execute(
                "INSERT INTO cards (id, project_id, title, body, tags_json, status, position, created_at, updated_at, sa_id, priority) VALUES ('still-a-long-id', 'proj-old', 'Legacy', '', '[]', 'todo', 2, 30, 30, NULL, 0)",
                [],
            )
            .unwrap();
        let patched = kanban_response_json(
            patch_kanban_card(
                State(state.clone()),
                AxumPath("still-a-long-id".to_string()),
                Json(serde_json::json!({"title": "Legacy kept"})),
            )
            .await,
        )
        .await;
        assert_eq!(patched["id"], "still-a-long-id");
        assert_eq!(patched["title"], "Legacy kept");

        let missing = patch_kanban_card(
            State(state.clone()),
            AxumPath("not-a-real-card".to_string()),
            Json(serde_json::json!({"title": "nope"})),
        )
        .await;
        assert_eq!(missing.status(), StatusCode::BAD_REQUEST);
        let missing_body: serde_json::Value = serde_json::from_slice(
            &to_bytes(missing.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert_eq!(missing_body["error"]["message"], "card not found");

        let created = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath("proj-old".to_string()),
                Json(serde_json::json!({"title": "Third"})),
            )
            .await,
        )
        .await;
        assert_eq!(created["id"], format!("{prefix}-3"));

        let other = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Other"})),
            )
            .await,
        )
        .await;
        let other_card = kanban_response_json(
            create_kanban_card(
                State(state),
                AxumPath(other["id"].as_str().unwrap().to_string()),
                Json(serde_json::json!({"title": "Other first"})),
            )
            .await,
        )
        .await;
        let other_id = other_card["id"].as_str().unwrap();
        assert!(other_id.ends_with("-1"));
        assert_ne!(other_id.split('-').next().unwrap(), prefix);
    }

    #[tokio::test]
    async fn kanban_board_keeps_empty_columns() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let project = kanban_response_json(
            create_kanban_project(State(state.clone()), Json(serde_json::json!({"name": "Empty"})))
                .await,
        )
        .await;
        let board = kanban_response_json(
            get_kanban_project(
                State(state),
                AxumPath(project["id"].as_str().unwrap().to_string()),
            )
            .await,
        )
        .await;
        let statuses: Vec<_> = board["columns"]
            .as_array()
            .unwrap()
            .iter()
            .map(|column| column["status"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(
            statuses,
            vec![
                "todo",
                "in_progress",
                "in_review",
                "done",
                "escalated",
                "cancelled"
            ]
        );
        for column in board["columns"].as_array().unwrap() {
            assert!(column["cards"].as_array().unwrap().is_empty());
        }
    }

    async fn kanban_response_parts(response: Response<Body>) -> (StatusCode, serde_json::Value) {
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let body = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
        (status, body)
    }

    #[tokio::test]
    async fn kanban_accepts_six_statuses_and_rejects_unknown() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let project = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Statuses"})),
            )
            .await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap().to_string();
        for status in [
            "todo",
            "in_progress",
            "in_review",
            "done",
            "escalated",
            "cancelled",
        ] {
            let card = kanban_response_json(
                create_kanban_card(
                    State(state.clone()),
                    AxumPath(project_id.clone()),
                    Json(serde_json::json!({"title": status, "status": status})),
                )
                .await,
            )
            .await;
            assert_eq!(card["status"], status);
        }
        let board = kanban_response_json(
            get_kanban_project(State(state.clone()), AxumPath(project_id.clone())).await,
        )
        .await;
        for status in [
            "todo",
            "in_progress",
            "in_review",
            "done",
            "escalated",
            "cancelled",
        ] {
            assert_eq!(kanban_column_titles(&board, status), vec![status.to_string()]);
        }
        let (status, body) = kanban_response_parts(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "nope", "status": "archived"})),
            )
            .await,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        let card_id = board["columns"][0]["cards"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();
        let (status, body) = kanban_response_parts(
            patch_kanban_card(
                State(state),
                AxumPath(card_id),
                Json(serde_json::json!({"status": "Esclated"})),
            )
            .await,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    }

    #[tokio::test]
    async fn kanban_reorder_across_columns_rewrites_only_destination() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let project = kanban_response_json(
            create_kanban_project(State(state.clone()), Json(serde_json::json!({"name": "Move"})))
                .await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap().to_string();
        let stay = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "stay", "status": "in_progress"})),
            )
            .await,
        )
        .await;
        let moving = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "moving"})),
            )
            .await,
        )
        .await;
        let anchor = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "anchor"})),
            )
            .await,
        )
        .await;
        let moving_id = moving["id"].as_str().unwrap().to_string();
        let stay_id = stay["id"].as_str().unwrap().to_string();
        let anchor_id = anchor["id"].as_str().unwrap().to_string();
        kanban_response_json(
            patch_kanban_card(
                State(state.clone()),
                AxumPath(moving_id.clone()),
                Json(serde_json::json!({"status": "in_progress"})),
            )
            .await,
        )
        .await;
        let moved = kanban_response_json(
            get_kanban_project(State(state.clone()), AxumPath(project_id.clone())).await,
        )
        .await;
        assert_eq!(kanban_column_titles(&moved, "todo"), vec!["anchor".to_string()]);
        assert_eq!(
            kanban_column_titles(&moved, "in_progress"),
            vec!["stay".to_string(), "moving".to_string()]
        );
        kanban_response_json(
            reorder_kanban_column(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"status": "in_progress", "ids": [moving_id, stay_id]})),
            )
            .await,
        )
        .await;
        let board = kanban_response_json(
            get_kanban_project(State(state.clone()), AxumPath(project_id.clone())).await,
        )
        .await;
        assert_eq!(
            kanban_column_titles(&board, "in_progress"),
            vec!["moving".to_string(), "stay".to_string()]
        );
        assert_eq!(kanban_column_titles(&board, "todo"), vec!["anchor".to_string()]);
        let positions: Vec<_> = board["columns"]
            .as_array()
            .unwrap()
            .iter()
            .find(|column| column["status"] == "in_progress")
            .unwrap()["cards"]
            .as_array()
            .unwrap()
            .iter()
            .map(|card| card["position"].as_i64().unwrap())
            .collect();
        assert_eq!(positions, vec![0, 1]);
        let (status, body) = kanban_response_parts(
            reorder_kanban_column(
                State(state),
                AxumPath(project_id),
                Json(serde_json::json!({"status": "todo", "ids": [anchor_id, moving_id]})),
            )
            .await,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    }

    #[tokio::test]
    async fn kanban_reorder_route_matches_destination_column() {
        use tower::ServiceExt;
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let project = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Router"})),
            )
            .await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap().to_string();
        let first = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "first", "status": "in_progress"})),
            )
            .await,
        )
        .await;
        let second = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "second", "status": "in_progress"})),
            )
            .await,
        )
        .await;
        let outside = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "outside"})),
            )
            .await,
        )
        .await;
        let first_id = first["id"].as_str().unwrap().to_string();
        let second_id = second["id"].as_str().unwrap().to_string();
        let outside_id = outside["id"].as_str().unwrap().to_string();
        let app = app_router(state);
        let reordered = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/kanban/projects/{project_id}/reorder"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(format!(
                        r#"{{"status":"in_progress","ids":["{first_id}","{second_id}"]}}"#
                    )))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(reordered.status(), StatusCode::OK);
        let reordered: serde_json::Value =
            serde_json::from_slice(&to_bytes(reordered.into_body(), 1024 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(
            reordered["ids"],
            serde_json::json!([first_id, second_id])
        );
        let board = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/kanban/projects/{project_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(board.status(), StatusCode::OK);
        let board: serde_json::Value =
            serde_json::from_slice(&to_bytes(board.into_body(), 1024 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(
            kanban_column_titles(&board, "in_progress"),
            vec!["first".to_string(), "second".to_string()]
        );
        assert_eq!(kanban_column_titles(&board, "todo"), vec!["outside".to_string()]);
        let rejected = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/kanban/projects/{project_id}/reorder"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(format!(
                        r#"{{"status":"in_progress","ids":["{first_id}","{outside_id}"]}}"#
                    )))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(rejected.status(), StatusCode::BAD_REQUEST);
        let board = app_router(Arc::new(test_app_state(String::new(), temp.path())))
            .oneshot(
                Request::builder()
                    .uri(format!("/kanban/projects/{project_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let board: serde_json::Value =
            serde_json::from_slice(&to_bytes(board.into_body(), 1024 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(
            kanban_column_titles(&board, "in_progress"),
            vec!["first".to_string(), "second".to_string()]
        );
    }

    #[tokio::test]
    async fn kanban_normalizes_tags_and_enforces_limits() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let project = kanban_response_json(
            create_kanban_project(State(state.clone()), Json(serde_json::json!({"name": "Tags"})))
                .await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap().to_string();
        let card = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "tagged", "tags": ["  alpha ", "beta"]})),
            )
            .await,
        )
        .await;
        assert_eq!(card["tags"], serde_json::json!(["alpha", "beta"]));
        let (status, body) = kanban_response_parts(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "blank", "tags": ["ok", "  "]})),
            )
            .await,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        let too_many: Vec<_> = (0..13).map(|index| format!("t{index}")).collect();
        let (status, _) = kanban_response_parts(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "many", "tags": too_many})),
            )
            .await,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, _) = kanban_response_parts(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "long", "tags": ["x".repeat(33)]})),
            )
            .await,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let patched = kanban_response_json(
            patch_kanban_card(
                State(state.clone()),
                AxumPath(card["id"].as_str().unwrap().to_string()),
                Json(serde_json::json!({"tags": ["beta", " alpha "]})),
            )
            .await,
        )
        .await;
        assert_eq!(patched["tags"], serde_json::json!(["beta", "alpha"]));
        let board = kanban_response_json(
            get_kanban_project(State(state), AxumPath(project_id)).await,
        )
        .await;
        assert_eq!(board["columns"][0]["cards"].as_array().unwrap().len(), 1);
        assert_eq!(
            board["columns"][0]["cards"][0]["tags"],
            serde_json::json!(["beta", "alpha"])
        );
    }

    #[tokio::test]
    async fn kanban_enforces_title_and_body_limits() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let project = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Limits"})),
            )
            .await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap().to_string();
        let (status, _) = kanban_response_parts(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "   "})),
            )
            .await,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, _) = kanban_response_parts(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "t".repeat(201)})),
            )
            .await,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, _) = kanban_response_parts(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "ok", "body": "b".repeat(20_001)})),
            )
            .await,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let card = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "  kept  ", "body": "b".repeat(20_000)})),
            )
            .await,
        )
        .await;
        assert_eq!(card["title"], "kept");
        assert_eq!(card["body"].as_str().unwrap().chars().count(), 20_000);
        let patched = kanban_response_json(
            patch_kanban_card(
                State(state.clone()),
                AxumPath(card["id"].as_str().unwrap().to_string()),
                Json(serde_json::json!({"title": "renamed"})),
            )
            .await,
        )
        .await;
        assert_eq!(patched["title"], "renamed");
        assert_eq!(patched["body"].as_str().unwrap().chars().count(), 20_000);
        let (status, _) = kanban_response_parts(
            patch_kanban_card(
                State(state),
                AxumPath(card["id"].as_str().unwrap().to_string()),
                Json(serde_json::json!({"body": "x".repeat(20_001)})),
            )
            .await,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn kanban_new_cards_insert_at_top_of_todo() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let project = kanban_response_json(
            create_kanban_project(State(state.clone()), Json(serde_json::json!({"name": "Top"})))
                .await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap().to_string();
        kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "older"})),
            )
            .await,
        )
        .await;
        kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "newer"})),
            )
            .await,
        )
        .await;
        let board = kanban_response_json(
            get_kanban_project(State(state), AxumPath(project_id)).await,
        )
        .await;
        assert_eq!(
            kanban_column_titles(&board, "todo"),
            vec!["newer".to_string(), "older".to_string()]
        );
        let positions: Vec<_> = board["columns"][0]["cards"]
            .as_array()
            .unwrap()
            .iter()
            .map(|card| card["position"].as_i64().unwrap())
            .collect();
        assert_eq!(positions, vec![0, 1]);
    }

    #[tokio::test]
    async fn kanban_concurrent_edits_keep_contiguous_positions() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let project = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Race"})),
            )
            .await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap().to_string();
        let mut created = Vec::new();
        for index in 0..4 {
            let card = kanban_response_json(
                create_kanban_card(
                    State(state.clone()),
                    AxumPath(project_id.clone()),
                    Json(serde_json::json!({"title": format!("seed-{index}")})),
                )
                .await,
            )
            .await;
            created.push(card["id"].as_str().unwrap().to_string());
        }
        let left_state = state.clone();
        let left_project = project_id.clone();
        let right_state = state.clone();
        let creating = tokio::spawn(async move {
            for index in 0..8 {
                let response = create_kanban_card(
                    State(left_state.clone()),
                    AxumPath(left_project.clone()),
                    Json(serde_json::json!({"title": format!("new-{index}")})),
                )
                .await;
                assert_eq!(response.status(), StatusCode::OK);
            }
        });
        let moving = tokio::spawn(async move {
            for id in created {
                let response = patch_kanban_card(
                    State(right_state.clone()),
                    AxumPath(id),
                    Json(serde_json::json!({"status": "in_progress"})),
                )
                .await;
                assert_eq!(response.status(), StatusCode::OK);
            }
        });
        creating.await.unwrap();
        moving.await.unwrap();
        let board = kanban_response_json(
            get_kanban_project(State(state), AxumPath(project_id)).await,
        )
        .await;
        for column in board["columns"].as_array().unwrap() {
            let positions: Vec<_> = column["cards"]
                .as_array()
                .unwrap()
                .iter()
                .map(|card| card["position"].as_i64().unwrap())
                .collect();
            let expected: Vec<_> = (0..positions.len() as i64).collect();
            assert_eq!(positions, expected, "{}", column["status"]);
        }
    }

    #[tokio::test]
    async fn kanban_database_file_is_private() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        kanban_response_json(
            create_kanban_project(State(state), Json(serde_json::json!({"name": "Private"}))).await,
        )
        .await;
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(temp.path().join("yahu/kanban.db"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[tokio::test]
    async fn kanban_routes_reject_unauthenticated_requests() {
        use tower::ServiceExt;
        let temp = tempfile::tempdir().unwrap();
        let mut state = test_app_state(String::new(), temp.path());
        state.insecure = false;
        state.auth_key = Some("secret".to_string());
        let response = app_router(Arc::new(state))
            .oneshot(
                Request::builder()
                    .uri("/kanban/projects")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        let body: serde_json::Value = serde_json::from_slice(
            &to_bytes(response.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert_eq!(body["error"]["message"], "login required");
    }

    #[tokio::test]
    async fn kanban_routes_list_projects_and_delete_cards() {
        use tower::ServiceExt;
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let app = app_router(state);
        let created = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/kanban/projects")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"name":"Board"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(created.status(), StatusCode::OK);
        let project: serde_json::Value = serde_json::from_slice(
            &to_bytes(created.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        let project_id = project["id"].as_str().unwrap();
        let listed = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/kanban/projects")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(listed.status(), StatusCode::OK);
        let projects: serde_json::Value = serde_json::from_slice(
            &to_bytes(listed.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert_eq!(projects["projects"][0]["name"], "Board");
        let card = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/kanban/projects/{project_id}/cards"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"title":"keep"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(card.status(), StatusCode::OK);
        let card: serde_json::Value =
            serde_json::from_slice(&to_bytes(card.into_body(), 1024 * 1024).await.unwrap())
                .unwrap();
        let card_id = card["id"].as_str().unwrap();
        let deleted = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!("/kanban/cards/{card_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(deleted.status(), StatusCode::OK);
        let board = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/kanban/projects/{project_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(board.status(), StatusCode::OK);
        let board: serde_json::Value =
            serde_json::from_slice(&to_bytes(board.into_body(), 1024 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(kanban_column_titles(&board, "todo"), Vec::<String>::new());
        let removed = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!("/kanban/projects/{project_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(removed.status(), StatusCode::OK);
        let listed = app
            .oneshot(
                Request::builder()
                    .uri("/kanban/projects")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(listed.status(), StatusCode::OK);
        let projects: serde_json::Value = serde_json::from_slice(
            &to_bytes(listed.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert!(projects["projects"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["id"] != project_id));
    }

    #[tokio::test]
    async fn kanban_mcp_initialize_is_stateless() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let response = kanban_mcp_http(
            State(state),
            HeaderMap::new(),
            axum::body::Bytes::from_static(
                br#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#,
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert!(response.headers().get("mcp-session-id").is_none());
        let body: serde_json::Value = serde_json::from_slice(
            &to_bytes(response.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert_eq!(body["jsonrpc"], "2.0");
        assert_eq!(body["id"], 1);
        assert_eq!(body["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(body["result"]["serverInfo"]["name"], "yahu-kanban");
    }

    #[tokio::test]
    async fn kanban_mcp_initialize_always_returns_plan_protocol() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        for requested in ["2025-03-26", "2024-11-05", "1999-01-01"] {
            let response = kanban_mcp_http(
                State(state.clone()),
                HeaderMap::new(),
                axum::body::Bytes::from(format!(
                    r#"{{"jsonrpc":"2.0","id":1,"method":"initialize","params":{{"protocolVersion":"{requested}"}}}}"#
                )),
            )
            .await;
            let body: serde_json::Value = serde_json::from_slice(
                &to_bytes(response.into_body(), 1024 * 1024).await.unwrap(),
            )
            .unwrap();
            assert_eq!(body["result"]["protocolVersion"], "2025-06-18", "{requested}");
        }
    }

    #[tokio::test]
    async fn kanban_mcp_lists_only_four_short_tools() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let mut headers = HeaderMap::new();
        headers.insert("mcp-protocol-version", "2025-03-26".parse().unwrap());
        let response = kanban_mcp_http(
            State(state.clone()),
            headers,
            axum::body::Bytes::from_static(
                br#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#,
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let body: serde_json::Value = serde_json::from_slice(
            &to_bytes(response.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        let tools = body["result"]["tools"].as_array().unwrap();
        let names: Vec<_> = tools
            .iter()
            .map(|tool| tool["name"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(
            names,
            vec![
                "kanban_list".to_string(),
                "kanban_read".to_string(),
                "kanban_edit".to_string(),
                "kanban_create".to_string()
            ]
        );
        for tool in tools {
            let words = tool["description"]
                .as_str()
                .unwrap()
                .split_whitespace()
                .count();
            assert!(words < 10, "{}", tool["description"]);
        }
        let rejected = kanban_mcp_http(
            State(state),
            HeaderMap::new(),
            axum::body::Bytes::from_static(
                br#"{"jsonrpc":"2.0","id":3,"method":"tools/list","params":{}}"#,
            ),
        )
        .await;
        assert_eq!(rejected.status(), StatusCode::BAD_REQUEST);
    }

    fn kanban_mcp_assert_short_descriptions(value: &serde_json::Value) {
        if let Some(description) = value.get("description").and_then(|item| item.as_str()) {
            let words = description.split_whitespace().count();
            assert!(words < 10, "{description} has {words} words");
        }
        match value {
            serde_json::Value::Array(items) => {
                for item in items {
                    kanban_mcp_assert_short_descriptions(item);
                }
            }
            serde_json::Value::Object(map) => {
                for item in map.values() {
                    kanban_mcp_assert_short_descriptions(item);
                }
            }
            _ => {}
        }
    }

    #[tokio::test]
    async fn kanban_mcp_tools_list_matches_plan_schema() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let mut headers = HeaderMap::new();
        headers.insert("mcp-protocol-version", "2025-06-18".parse().unwrap());
        let response = kanban_mcp_http(
            State(state),
            headers,
            axum::body::Bytes::from_static(
                br#"{"jsonrpc":"2.0","id":21,"method":"tools/list","params":{}}"#,
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let body: serde_json::Value = serde_json::from_slice(
            &to_bytes(response.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        let tools = &body["result"]["tools"];
        kanban_mcp_assert_short_descriptions(tools);
        assert_eq!(
            tools,
            &serde_json::json!([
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
        );
        let text = tools.to_string();
        assert!(!text.contains("\"action\""), "{text}");
        assert!(!text.contains("\"project\""), "{text}");
        assert!(!text.contains("\"card\""), "{text}");
    }

    #[tokio::test]
    async fn kanban_mcp_rejects_unknown_tools_and_delete() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let mut headers = HeaderMap::new();
        headers.insert("mcp-protocol-version", "2024-11-05".parse().unwrap());
        let unknown = kanban_mcp_http(
            State(state.clone()),
            headers.clone(),
            axum::body::Bytes::from_static(
                br#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"kanban_delete","arguments":{}}}"#,
            ),
        )
        .await;
        assert_eq!(unknown.status(), StatusCode::OK);
        let unknown: serde_json::Value = serde_json::from_slice(
            &to_bytes(unknown.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert_eq!(unknown["error"]["message"], "unknown tool");
        let deleted = kanban_mcp_http(
            State(state),
            headers,
            axum::body::Bytes::from_static(
                br#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"kanban_edit","arguments":{"action":"delete","card":"x"}}}"#,
            ),
        )
        .await;
        let deleted: serde_json::Value = serde_json::from_slice(
            &to_bytes(deleted.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert_eq!(deleted["error"]["message"], "delete is not allowed");
        assert!(deleted.get("result").is_none(), "{deleted}");
    }

    async fn kanban_mcp_tool(state: Arc<AppState>, payload: &str) -> serde_json::Value {
        let mut headers = HeaderMap::new();
        headers.insert("mcp-protocol-version", "2025-06-18".parse().unwrap());
        let response = kanban_mcp_http(
            State(state),
            headers,
            axum::body::Bytes::from(payload.to_string()),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let body: serde_json::Value = serde_json::from_slice(
            &to_bytes(response.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        serde_json::from_str(body["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
    }

    async fn kanban_mcp_rpc(state: Arc<AppState>, payload: &str) -> serde_json::Value {
        let mut headers = HeaderMap::new();
        headers.insert("mcp-protocol-version", "2025-06-18".parse().unwrap());
        let response = kanban_mcp_http(
            State(state),
            headers,
            axum::body::Bytes::from(payload.to_string()),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        serde_json::from_slice(&to_bytes(response.into_body(), 1024 * 1024).await.unwrap()).unwrap()
    }

    #[tokio::test]
    async fn kanban_mcp_create_makes_a_batch_and_requires_kanban_id() {
        let temp = tempfile::tempdir().unwrap();
        let mut app_state = test_app_state(String::new(), temp.path());
        let (kanban_events, _) = broadcast::channel::<String>(16);
        app_state.kanban_events = kanban_events;
        let state = Arc::new(app_state);
        let project = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Created"})),
            )
            .await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap();
        let missing = kanban_mcp_rpc(
            state.clone(),
            r#"{"jsonrpc":"2.0","id":31,"method":"tools/call","params":{"name":"kanban_create","arguments":{"cards":[{"title":"orphan"}]}}}"#,
        )
        .await;
        assert_eq!(missing["error"]["message"], "kanban_id required");
        let rejected = kanban_mcp_rpc(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":32,"method":"tools/call","params":{{"name":"kanban_create","arguments":{{"kanban_id":"{project_id}","cards":[{{"title":"kept"}},{{"title":"active","status":"in_progress"}}]}}}}}}"#
            ),
        )
        .await;
        assert_eq!(rejected["error"]["message"], "sa_id required");
        let board = kanban_response_json(
            get_kanban_project(State(state.clone()), AxumPath(project_id.to_string())).await,
        )
        .await;
        assert!(kanban_column_titles(&board, "todo").is_empty());
        let mut live_events = state.kanban_events.subscribe();
        let created = kanban_mcp_tool(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":33,"method":"tools/call","params":{{"name":"kanban_create","arguments":{{"kanban_id":"{project_id}","cards":[{{"title":"first","body":"hello","tags":["a"]}},{{"title":"second","status":"in_review","sa_id":"qa-sa"}}]}}}}}}"#
            ),
        )
        .await;
        let delta: serde_json::Value = serde_json::from_str(&live_events.try_recv().unwrap()).unwrap();
        assert_eq!(delta["cards"].as_array().unwrap().len(), 2);
        assert_eq!(delta["columns"]["todo"].as_array().unwrap().len(), 1);
        assert_eq!(delta["columns"]["in_review"].as_array().unwrap().len(), 1);
        assert_eq!(created["cards"].as_array().unwrap().len(), 2);
        assert_eq!(created["cards"][0]["status"], "todo");
        assert_eq!(created["cards"][0]["body"], "hello");
        assert_eq!(created["cards"][1]["status"], "in_review");
        assert_eq!(created["cards"][1]["sa_id"], "qa-sa");
        let board = kanban_response_json(
            get_kanban_project(State(state), AxumPath(project_id.to_string())).await,
        )
        .await;
        assert_eq!(kanban_column_titles(&board, "todo"), vec!["first".to_string()]);
        assert_eq!(kanban_column_titles(&board, "in_review"), vec!["second".to_string()]);
    }

    #[tokio::test]
    async fn kanban_priority_orders_cards_inside_a_column() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let project = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Ordered"})),
            )
            .await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap();
        let created = kanban_mcp_tool(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":41,"method":"tools/call","params":{{"name":"kanban_create","arguments":{{"kanban_id":"{project_id}","cards":[{{"title":"later","priority":2}},{{"title":"sooner","priority":-1}}]}}}}}}"#
            ),
        )
        .await;
        assert_eq!(created["cards"][0]["priority"], 2);
        assert_eq!(created["cards"][1]["priority"], -1);
        let later_id = created["cards"][0]["id"].as_str().unwrap();
        let sooner_id = created["cards"][1]["id"].as_str().unwrap();
        let listed = kanban_mcp_tool(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":42,"method":"tools/call","params":{{"name":"kanban_list","arguments":{{"kanban_id":"{project_id}","statuses":["todo"]}}}}}}"#
            ),
        )
        .await;
        let titles: Vec<_> = listed["cards"]
            .as_array()
            .unwrap()
            .iter()
            .map(|card| card["title"].as_str().unwrap())
            .collect();
        assert_eq!(titles, vec!["sooner", "later"]);
        assert_eq!(listed["cards"][0]["priority"], -1);
        assert_eq!(listed["cards"][1]["priority"], 2);
        assert!(listed["cards"][0].get("position").is_none());
        let read = kanban_mcp_tool(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":43,"method":"tools/call","params":{{"name":"kanban_read","arguments":{{"ids":["{later_id}","{sooner_id}"]}}}}}}"#
            ),
        )
        .await;
        assert_eq!(read["cards"][0]["priority"], 2);
        assert_eq!(read["cards"][1]["priority"], -1);
        let edited = kanban_mcp_tool(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":44,"method":"tools/call","params":{{"name":"kanban_edit","arguments":{{"cards":[{{"id":"{later_id}","priority":-3}}]}}}}}}"#
            ),
        )
        .await;
        assert_eq!(edited["cards"][0]["priority"], -3);
        let board = kanban_response_json(
            get_kanban_project(State(state.clone()), AxumPath(project_id.to_string())).await,
        )
        .await;
        assert_eq!(
            kanban_column_titles(&board, "todo"),
            vec!["later".to_string(), "sooner".to_string()]
        );
        let rejected = kanban_mcp_rpc(
            state,
            &format!(
                r#"{{"jsonrpc":"2.0","id":45,"method":"tools/call","params":{{"name":"kanban_edit","arguments":{{"cards":[{{"id":"{sooner_id}","priority":"high"}}]}}}}}}"#
            ),
        )
        .await;
        assert_eq!(rejected["error"]["message"], "invalid priority");
    }

    #[tokio::test]
    async fn kanban_mcp_list_call_uses_plan_arguments() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let project = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Listed"})),
            )
            .await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap().to_string();
        let other = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Other"})),
            )
            .await,
        )
        .await;
        kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(other["id"].as_str().unwrap().to_string()),
                Json(serde_json::json!({"title": "foreign", "body": "other secret"})),
            )
            .await,
        )
        .await;
        let done = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "done-card", "status": "done", "body": "done secret", "tags": ["ship"]})),
            )
            .await,
        )
        .await;
        let old = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "todo-old", "body": "old secret"})),
            )
            .await,
        )
        .await;
        let new_card = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "todo-new", "body": "new secret", "tags": ["  alpha  "]})),
            )
            .await,
        )
        .await;
        kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "progress", "status": "in_progress", "body": "progress secret"})),
            )
            .await,
        )
        .await;
        let listed = kanban_mcp_tool(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{{"name":"kanban_list","arguments":{{"kanban_id":"{project_id}","statuses":["done","todo"]}}}}}}"#
            ),
        )
        .await;
        let cards = listed["cards"].as_array().expect("plan list returns cards");
        assert_eq!(
            cards
                .iter()
                .map(|card| card["title"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["todo-new", "todo-old", "done-card"]
        );
        assert_eq!(cards[0]["id"], new_card["id"]);
        assert_eq!(cards[1]["id"], old["id"]);
        assert_eq!(cards[2]["id"], done["id"]);
        assert_eq!(cards[0]["status"], "todo");
        assert_eq!(cards[2]["status"], "done");
        assert_eq!(cards[0]["tags"], serde_json::json!(["alpha"]));
        assert_eq!(cards[2]["tags"], serde_json::json!(["ship"]));
        assert!(cards[0]["updated_at"].is_number());
        for card in cards {
            assert!(card.get("body").is_none(), "{card}");
            assert!(card.get("position").is_none(), "{card}");
            assert!(card.get("project_id").is_none(), "{card}");
        }
        let text = listed.to_string();
        assert!(!text.contains("secret"), "{text}");
        assert!(!text.contains("foreign"), "{text}");
        assert!(!text.contains("progress"), "{text}");
        assert!(!text.contains("Listed"), "{text}");
        for index in 0..9 {
            kanban_response_json(
                create_kanban_card(
                    State(state.clone()),
                    AxumPath(project_id.clone()),
                    Json(serde_json::json!({"title": format!("extra-{index}")})),
                )
                .await,
            )
            .await;
        }
        let limited = kanban_mcp_tool(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":61,"method":"tools/call","params":{{"name":"kanban_list","arguments":{{"kanban_id":"{project_id}","statuses":["todo","done"]}}}}}}"#
            ),
        )
        .await;
        assert_eq!(limited["cards"].as_array().unwrap().len(), 10);
        let missing = kanban_mcp_rpc(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":62,"method":"tools/call","params":{{"name":"kanban_list","arguments":{{"kanban_id":"{project_id}"}}}}}}"#
            ),
        )
        .await;
        assert!(missing.get("error").is_some(), "{missing}");
        assert!(missing.get("result").is_none(), "{missing}");
        let too_many = kanban_mcp_rpc(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":63,"method":"tools/call","params":{{"name":"kanban_list","arguments":{{"kanban_id":"{project_id}","statuses":["todo"],"limit":101}}}}}}"#
            ),
        )
        .await;
        assert!(too_many.get("error").is_some(), "{too_many}");
        let old_schema = kanban_mcp_rpc(
            state,
            r#"{"jsonrpc":"2.0","id":64,"method":"tools/call","params":{"name":"kanban_list","arguments":{}}}"#,
        )
        .await;
        assert!(old_schema["error"]["message"].as_str().unwrap().contains("kanban_id required"), "{old_schema}");
        assert!(old_schema.get("result").is_none(), "{old_schema}");
    }

    #[tokio::test]
    async fn kanban_mcp_list_omits_card_bodies() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let project = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Listed"})),
            )
            .await,
        )
        .await;
        kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project["id"].as_str().unwrap().to_string()),
                Json(serde_json::json!({"title": "visible", "body": "secret body"})),
            )
            .await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap();
        let listed = kanban_mcp_tool(
            state,
            &format!(
                r#"{{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{{"name":"kanban_list","arguments":{{"kanban_id":"{project_id}","statuses":["todo"]}}}}}}"#
            ),
        )
        .await;
        let text = listed.to_string();
        assert!(text.contains("visible"), "{text}");
        assert!(!text.contains("Listed"), "{text}");
        assert!(!text.contains("secret body"), "{text}");
        assert!(!text.contains("\"body\""), "{text}");
    }

    #[tokio::test]
    async fn kanban_mcp_read_call_preserves_request_order() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let project = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Readable"})),
            )
            .await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap().to_string();
        let first = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "first", "body": "first body", "tags": ["one"]})),
            )
            .await,
        )
        .await;
        let second = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "second", "body": "second body", "status": "done"})),
            )
            .await,
        )
        .await;
        let first_id = first["id"].as_str().unwrap();
        let second_id = second["id"].as_str().unwrap();
        let read = kanban_mcp_tool(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{{"name":"kanban_read","arguments":{{"ids":["{second_id}","{first_id}"]}}}}}}"#
            ),
        )
        .await;
        let cards = read["cards"].as_array().expect("plan read returns cards");
        assert_eq!(cards.len(), 2);
        assert_eq!(cards[0]["id"], second_id);
        assert_eq!(cards[0]["body"], "second body");
        assert_eq!(cards[0]["project_id"], project_id);
        assert_eq!(cards[0]["status"], "done");
        assert_eq!(cards[1]["id"], first_id);
        assert_eq!(cards[1]["body"], "first body");
        assert_eq!(cards[1]["title"], "first");
        assert_eq!(cards[1]["tags"], serde_json::json!(["one"]));
        assert!(cards[1]["updated_at"].is_number());
        let ids: Vec<_> = (0..51).map(|index| format!("missing-{index}")).collect();
        let too_many = kanban_mcp_rpc(
            state.clone(),
            &serde_json::json!({
                "jsonrpc": "2.0",
                "id": 71,
                "method": "tools/call",
                "params": {"name": "kanban_read", "arguments": {"ids": ids}}
            })
            .to_string(),
        )
        .await;
        assert!(too_many.get("error").is_some(), "{too_many}");
        let old_schema = kanban_mcp_rpc(
            state,
            &format!(
                r#"{{"jsonrpc":"2.0","id":72,"method":"tools/call","params":{{"name":"kanban_read","arguments":{{"project":"{project_id}","card":"{first_id}"}}}}}}"#
            ),
        )
        .await;
        assert!(old_schema.get("error").is_some(), "{old_schema}");
        assert!(old_schema.get("result").is_none(), "{old_schema}");
    }

    #[tokio::test]
    async fn kanban_mcp_read_returns_card_body() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let project = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Readable"})),
            )
            .await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap();
        let card = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.to_string()),
                Json(serde_json::json!({"title": "visible", "body": "secret body"})),
            )
            .await,
        )
        .await;
        let card_id = card["id"].as_str().unwrap();
        let read = kanban_mcp_tool(
            state,
            &format!(
                r#"{{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{{"name":"kanban_read","arguments":{{"ids":["{card_id}"]}}}}}}"#
            ),
        )
        .await;
        assert_eq!(read["cards"][0]["title"], "visible");
        assert_eq!(read["cards"][0]["body"], "secret body");
    }

    #[tokio::test]
    async fn kanban_mcp_edit_call_applies_cards_atomically() {
        let temp = tempfile::tempdir().unwrap();
        let mut app_state = test_app_state(String::new(), temp.path());
        let (kanban_events, _) = broadcast::channel::<String>(16);
        app_state.kanban_events = kanban_events;
        let state = Arc::new(app_state);
        let project = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Edited"})),
            )
            .await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap().to_string();
        let anchor = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "anchor", "status": "done", "body": "anchor body"})),
            )
            .await,
        )
        .await;
        let alpha = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "alpha", "body": "alpha body", "tags": ["keep"]})),
            )
            .await,
        )
        .await;
        let beta = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "beta", "body": "beta body", "tags": ["stay"]})),
            )
            .await,
        )
        .await;
        let anchor_id = anchor["id"].as_str().unwrap();
        let alpha_id = alpha["id"].as_str().unwrap();
        let beta_id = beta["id"].as_str().unwrap();
        let mut live_events = state.kanban_events.subscribe();
        let patched = kanban_mcp_tool(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{{"name":"kanban_edit","arguments":{{"cards":[{{"id":"{alpha_id}","title":"alpha renamed"}},{{"id":"{beta_id}","tags":["fresh"],"body":"rewritten"}}]}}}}}}"#
            ),
        )
        .await;
        let edit_delta: serde_json::Value = serde_json::from_str(&live_events.try_recv().unwrap()).unwrap();
        assert_eq!(edit_delta["cards"].as_array().unwrap().len(), 2);
        assert_eq!(edit_delta["cards"][0]["title"], "alpha renamed");
        let cards = patched["cards"].as_array().expect("plan edit returns cards");
        assert_eq!(cards[0]["id"], alpha_id);
        assert_eq!(cards[0]["title"], "alpha renamed");
        assert_eq!(cards[0]["body"], "alpha body");
        assert_eq!(cards[0]["tags"], serde_json::json!(["keep"]));
        assert_eq!(cards[0]["status"], "todo");
        assert_eq!(cards[1]["title"], "beta");
        assert_eq!(cards[1]["body"], "rewritten");
        assert_eq!(cards[1]["tags"], serde_json::json!(["fresh"]));
        let moved = kanban_mcp_tool(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{{"name":"kanban_edit","arguments":{{"cards":[{{"id":"{alpha_id}","status":"done"}}]}}}}}}"#
            ),
        )
        .await;
        let move_delta: serde_json::Value = serde_json::from_str(&live_events.try_recv().unwrap()).unwrap();
        assert_eq!(move_delta["cards"][0]["status"], "done");
        let move_alert: serde_json::Value = serde_json::from_str(&live_events.try_recv().unwrap()).unwrap();
        assert_eq!(move_alert["kind"], "alert");
        assert_eq!(moved["cards"][0]["status"], "done");
        assert_eq!(moved["cards"][0]["title"], "alpha renamed");
        assert_eq!(moved["cards"][0]["body"], "alpha body");
        let board = kanban_response_json(
            get_kanban_project(State(state.clone()), AxumPath(project_id.clone())).await,
        )
        .await;
        assert_eq!(
            kanban_column_titles(&board, "done"),
            vec!["anchor".to_string(), "alpha renamed".to_string()]
        );
        assert_eq!(kanban_column_titles(&board, "todo"), vec!["beta".to_string()]);
        let _ = anchor_id;
        let rejected = kanban_mcp_rpc(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{{"name":"kanban_edit","arguments":{{"cards":[{{"id":"{beta_id}","title":"beta changed"}},{{"id":"{alpha_id}","status":"archived"}}]}}}}}}"#
            ),
        )
        .await;
        assert!(rejected.get("error").is_some(), "{rejected}");
        assert!(rejected.get("result").is_none(), "{rejected}");
        let after = kanban_response_json(
            get_kanban_project(State(state.clone()), AxumPath(project_id.clone())).await,
        )
        .await;
        assert_eq!(kanban_column_titles(&after, "todo"), vec!["beta".to_string()]);
        assert_eq!(
            kanban_column_titles(&after, "done"),
            vec!["anchor".to_string(), "alpha renamed".to_string()]
        );
        let old_schema = kanban_mcp_rpc(
            state,
            &format!(
                r#"{{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{{"name":"kanban_edit","arguments":{{"action":"update","card":"{beta_id}","title":"from action"}}}}}}"#
            ),
        )
        .await;
        assert!(old_schema.get("error").is_some(), "{old_schema}");
        assert!(old_schema.get("result").is_none(), "{old_schema}");
    }

    #[tokio::test]
    async fn kanban_mcp_edit_creates_updates_and_moves() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let project = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Edited"})),
            )
            .await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap().to_string();
        let created = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "first", "body": "hello"})),
            )
            .await,
        )
        .await;
        assert_eq!(created["title"], "first");
        assert_eq!(created["body"], "hello");
        let card_id = created["id"].as_str().unwrap();
        let updated = kanban_mcp_tool(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{{"name":"kanban_edit","arguments":{{"cards":[{{"id":"{card_id}","title":"renamed"}}]}}}}}}"#
            ),
        )
        .await;
        assert_eq!(updated["cards"][0]["title"], "renamed");
        assert_eq!(updated["cards"][0]["body"], "hello");
        let moved = kanban_mcp_tool(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{{"name":"kanban_edit","arguments":{{"cards":[{{"id":"{card_id}","status":"done"}}]}}}}}}"#
            ),
        )
        .await;
        assert_eq!(moved["cards"][0]["status"], "done");
        let board = kanban_response_json(
            get_kanban_project(State(state), AxumPath(project_id)).await,
        )
        .await;
        assert_eq!(kanban_column_titles(&board, "done"), vec!["renamed".to_string()]);
    }

    #[tokio::test]
    async fn kanban_mcp_progress_and_review_require_sa_id() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let project = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Delegated"})),
            )
            .await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap().to_string();
        let created = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "handoff"})),
            )
            .await,
        )
        .await;
        let card_id = created["id"].as_str().unwrap().to_string();
        let dragged = kanban_response_json(
            patch_kanban_card(
                State(state.clone()),
                AxumPath(card_id.clone()),
                Json(serde_json::json!({"status": "in_progress"})),
            )
            .await,
        )
        .await;
        assert_eq!(dragged["id"], card_id);
        let titled = kanban_mcp_tool(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":20,"method":"tools/call","params":{{"name":"kanban_edit","arguments":{{"cards":[{{"id":"{card_id}","title":"still dragging"}}]}}}}}}"#
            ),
        )
        .await;
        assert_eq!(titled["cards"][0]["status"], "in_progress");
        assert!(titled["cards"][0]["sa_id"].is_null());
        let missing = kanban_mcp_rpc(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":21,"method":"tools/call","params":{{"name":"kanban_edit","arguments":{{"cards":[{{"id":"{card_id}","status":"in_review"}}]}}}}}}"#
            ),
        )
        .await;
        assert_eq!(missing["error"]["message"], "sa_id required");
        let blank = kanban_mcp_rpc(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":22,"method":"tools/call","params":{{"name":"kanban_edit","arguments":{{"cards":[{{"id":"{card_id}","status":"in_progress","sa_id":"  "}}]}}}}}}"#
            ),
        )
        .await;
        assert_eq!(blank["error"]["message"], "sa_id required");
        let moved = kanban_mcp_tool(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":23,"method":"tools/call","params":{{"name":"kanban_edit","arguments":{{"cards":[{{"id":"{card_id}","status":"in_review","sa_id":"sa-review-1"}}]}}}}}}"#
            ),
        )
        .await;
        assert_eq!(moved["cards"][0]["status"], "in_review");
        assert_eq!(moved["cards"][0]["sa_id"], "sa-review-1");
        let kept = kanban_mcp_tool(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":24,"method":"tools/call","params":{{"name":"kanban_edit","arguments":{{"cards":[{{"id":"{card_id}","title":"handoff kept"}}]}}}}}}"#
            ),
        )
        .await;
        assert_eq!(kept["cards"][0]["sa_id"], "sa-review-1");
        let read = kanban_mcp_tool(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":25,"method":"tools/call","params":{{"name":"kanban_read","arguments":{{"ids":["{card_id}"]}}}}}}"#
            ),
        )
        .await;
        assert_eq!(read["cards"][0]["sa_id"], "sa-review-1");
        let board = kanban_response_json(
            get_kanban_project(State(state), AxumPath(project_id)).await,
        )
        .await;
        let card = board["columns"]
            .as_array()
            .unwrap()
            .iter()
            .find(|column| column["status"] == "in_review")
            .unwrap()["cards"][0]
            .clone();
        assert_eq!(card["sa_id"], "sa-review-1");
        assert_eq!(card["title"], "handoff kept");
    }

    #[tokio::test]
    async fn kanban_mcp_failed_edit_rolls_back() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let project = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Atomic"})),
            )
            .await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap().to_string();
        let card = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "stable"})),
            )
            .await,
        )
        .await;
        let card_id = card["id"].as_str().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("mcp-protocol-version", "2025-06-18".parse().unwrap());
        let response = kanban_mcp_http(
            State(state.clone()),
            headers,
            axum::body::Bytes::from(format!(
                r#"{{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{{"name":"kanban_edit","arguments":{{"action":"move","card":"{card_id}","status":"done","title":"changed","ids":["missing"]}}}}}}"#
            )),
        )
        .await;
        let body: serde_json::Value = serde_json::from_slice(
            &to_bytes(response.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert!(body.get("error").is_some(), "{body}");
        let board = kanban_response_json(
            get_kanban_project(State(state), AxumPath(project_id)).await,
        )
        .await;
        assert_eq!(kanban_column_titles(&board, "todo"), vec!["stable".to_string()]);
        assert!(kanban_column_titles(&board, "done").is_empty());
    }

    #[tokio::test]
    async fn kanban_mcp_accepts_initialized_notification() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let mut headers = HeaderMap::new();
        headers.insert("mcp-protocol-version", "2025-06-18".parse().unwrap());
        let response = kanban_mcp_http(
            State(state),
            headers,
            axum::body::Bytes::from_static(
                br#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::ACCEPTED);
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        assert!(bytes.is_empty());
    }

    #[tokio::test]
    async fn kanban_mcp_serves_post_only_and_refuses_a_busy_port() {
        use tower::ServiceExt;
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let response = kanban_mcp_router(state)
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/mcp")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
        let held = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = held.local_addr().unwrap().port();
        let err = kanban_mcp_bind(format!("127.0.0.1:{port}").parse().unwrap())
            .await
            .unwrap_err();
        let message = err.to_string();
        assert!(message.contains("already in use"), "{message}");
        assert!(message.contains(&port.to_string()), "{message}");
        assert_eq!(KANBAN_MCP_ADDR, "127.0.0.1:9643");
    }

    #[tokio::test]
    async fn kanban_project_list_counts_open_columns() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let project = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Counts"})),
            )
            .await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap();
        for (title, status) in [
            ("a", "in_progress"),
            ("b", "in_progress"),
            ("c", "in_review"),
            ("d", "todo"),
            ("e", "done"),
        ] {
            kanban_response_json(
                create_kanban_card(
                    State(state.clone()),
                    AxumPath(project_id.to_string()),
                    Json(serde_json::json!({"title": title, "status": status})),
                )
                .await,
            )
            .await;
        }
        let listed = kanban_response_json(list_kanban_projects(State(state)).await).await;
        let row = &listed["projects"][0];
        assert_eq!(row["in_progress"], 2);
        assert_eq!(row["in_review"], 1);
        assert_eq!(row["todo"], 1);
    }

    #[tokio::test]
    async fn kanban_project_list_ranks_active_work_before_todo() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let mut ids = Vec::new();
        for (name, cards) in [
            ("Todo heavy", vec![("todo", 3)]),
            ("One active", vec![("in_progress", 1)]),
            ("Most active", vec![("in_progress", 1), ("in_review", 2)]),
            ("One todo", vec![("todo", 1)]),
        ] {
            let project = kanban_response_json(
                create_kanban_project(State(state.clone()), Json(serde_json::json!({"name": name})))
                    .await,
            )
            .await;
            let project_id = project["id"].as_str().unwrap().to_string();
            for (status, count) in cards {
                for index in 0..count {
                    kanban_response_json(
                        create_kanban_card(
                            State(state.clone()),
                            AxumPath(project_id.clone()),
                            Json(serde_json::json!({"title": format!("{status}-{index}"), "status": status})),
                        )
                        .await,
                    )
                    .await;
                }
            }
            ids.push(project_id);
        }
        let listed = kanban_response_json(list_kanban_projects(State(state)).await).await;
        let order: Vec<_> = listed["projects"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["id"].as_str().unwrap())
            .collect();
        assert_eq!(order, vec![ids[2].as_str(), ids[1].as_str(), ids[0].as_str(), ids[3].as_str()]);
    }

    #[tokio::test]
    async fn kanban_history_records_every_change_and_hides_api_source() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let project = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "History"})),
            )
            .await,
        )
        .await;
        let project_id = project["id"].as_str().unwrap();
        let created = kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.to_string()),
                Json(serde_json::json!({"title": "API card", "body": "one"})),
            )
            .await,
        )
        .await;
        let card_id = created["id"].as_str().unwrap();
        kanban_response_json(
            patch_kanban_card(
                State(state.clone()),
                AxumPath(card_id.to_string()),
                Json(serde_json::json!({"body": "two", "tags": ["label"]})),
            )
            .await,
        )
        .await;
        kanban_response_json(
            delete_kanban_card(State(state.clone()), AxumPath(card_id.to_string())).await,
        )
        .await;
        let agent = kanban_mcp_tool(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"kanban_create","arguments":{{"kanban_id":"{project_id}","cards":[{{"title":"Agent card"}}]}}}}}}"#
            ),
        )
        .await;
        let agent_id = agent["cards"][0]["id"].as_str().unwrap();
        kanban_mcp_tool(
            state.clone(),
            &format!(
                r#"{{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{{"name":"kanban_edit","arguments":{{"cards":[{{"id":"{agent_id}","title":"Agent moved","status":"done"}}]}}}}}}"#
            ),
        )
        .await;
        let history = kanban_response_json(
            list_kanban_history(
                State(state.clone()),
                AxumPath(project_id.to_string()),
                Query(KanbanHistoryQuery {
                    before_seq: None,
                    after_seq: None,
                    at: None,
                    limit: Some(10),
                }),
            )
            .await,
        )
        .await;
        let events = history["events"].as_array().unwrap();
        assert_eq!(events.len(), 5);
        assert!(events.windows(2).all(|pair| pair[0]["seq"].as_i64() > pair[1]["seq"].as_i64()));
        assert_eq!(events[0]["title"], "Agent moved");
        assert_eq!(events[0]["status"], "done");
        assert_eq!(events[0]["source"], "Agent");
        assert_eq!(events[1]["title"], "Agent card");
        assert_eq!(events[1]["source"], "Agent");
        assert!(events[2].get("source").is_none());
        assert_eq!(events[2]["title"], "API card");
        assert!(events[3].get("source").is_none());
        assert!(events[4].get("source").is_none());
        assert_eq!(events[4]["title"], "API card");
        assert_eq!(history["has_older"], false);
        let page = kanban_response_json(
            list_kanban_history(
                State(state.clone()),
                AxumPath(project_id.to_string()),
                Query(KanbanHistoryQuery {
                    before_seq: events[0]["seq"].as_i64(),
                    after_seq: None,
                    at: None,
                    limit: Some(2),
                }),
            )
            .await,
        )
        .await;
        assert_eq!(page["events"].as_array().unwrap().len(), 2);
        assert_eq!(page["has_older"], true);
        assert_eq!(page["has_newer"], true);
        let conn = rusqlite::Connection::open(temp.path().join("yahu/kanban.db")).unwrap();
        conn.execute("UPDATE events SET created_at = seq", []).unwrap();
        let ranged = kanban_response_json(
            list_kanban_history(
                State(state.clone()),
                AxumPath(project_id.to_string()),
                Query(KanbanHistoryQuery {
                    before_seq: None,
                    after_seq: None,
                    at: None,
                    limit: Some(10),
                }),
            )
            .await,
        )
        .await;
        let jumped = kanban_response_json(
            list_kanban_history(
                State(state),
                AxumPath(project_id.to_string()),
                Query(KanbanHistoryQuery {
                    before_seq: None,
                    after_seq: None,
                    at: ranged["oldest"].as_i64(),
                    limit: Some(1),
                }),
            )
            .await,
        )
        .await;
        assert_eq!(jumped["events"][0]["created_at"], ranged["oldest"]);
        assert_eq!(jumped["events"][0]["seq"], events.last().unwrap()["seq"]);
    }

    #[tokio::test]
    async fn kanban_project_rename_keeps_cards_and_rejects_blank_names() {
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(String::new(), temp.path()));
        let created = kanban_response_json(
            create_kanban_project(
                State(state.clone()),
                Json(serde_json::json!({"name": "Before"})),
            )
            .await,
        )
        .await;
        let project_id = created["id"].as_str().unwrap().to_string();
        kanban_response_json(
            create_kanban_card(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"title": "Kept"})),
            )
            .await,
        )
        .await;
        let renamed = kanban_response_json(
            rename_kanban_project(
                State(state.clone()),
                AxumPath(project_id.clone()),
                Json(serde_json::json!({"name": "  After  "})),
            )
            .await,
        )
        .await;
        assert_eq!(renamed["name"], "After");
        let listed = kanban_response_json(list_kanban_projects(State(state.clone())).await).await;
        assert_eq!(listed["projects"][0]["name"], "After");
        let board = kanban_response_json(
            get_kanban_project(State(state.clone()), AxumPath(project_id.clone())).await,
        )
        .await;
        assert_eq!(board["name"], "After");
        assert_eq!(kanban_column_titles(&board, "todo"), vec!["Kept".to_string()]);
        let blank = rename_kanban_project(
            State(state.clone()),
            AxumPath(project_id.clone()),
            Json(serde_json::json!({"name": "   "})),
        )
        .await;
        assert_eq!(blank.status(), StatusCode::BAD_REQUEST);
        let missing = rename_kanban_project(
            State(state),
            AxumPath("missing".to_string()),
            Json(serde_json::json!({"name": "Nope"})),
        )
        .await;
        assert_eq!(missing.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn kanban_delegation_uses_the_session_api_before_a_delegation_row() {
        async fn api_session(AxumPath(session_id): AxumPath<String>) -> Response<Body> {
            let session = match session_id.as_str() {
                "child" => serde_json::json!({"id": "child", "source": "subagent", "parent_session_id": "mid", "ended_at": null}),
                "mid" => serde_json::json!({"id": "mid", "source": "subagent", "parent_session_id": "main", "ended_at": 10.0}),
                "main" => serde_json::json!({"id": "main", "source": "api", "parent_session_id": null, "ended_at": 20.0}),
                _ => return json_error(StatusCode::NOT_FOUND, "session not found"),
            };
            Json(serde_json::json!({"object": "hermes.session", "session": session})).into_response()
        }
        let app = Router::new().route("/api/sessions/{session_id}", get(api_session));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let temp = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE async_delegations (
                delegation_id TEXT PRIMARY KEY,
                origin_ui_session_id TEXT,
                origin_session_id TEXT,
                parent_session_id TEXT,
                task_json TEXT,
                result_json TEXT
            );
            CREATE TABLE messages (
                id INTEGER PRIMARY KEY,
                session_id TEXT,
                content TEXT,
                tool_calls TEXT
            );
            INSERT INTO async_delegations (
                delegation_id, origin_ui_session_id, origin_session_id, parent_session_id, task_json, result_json
            ) VALUES ('deleg_abc12345', 'main', 'main', 'mid', '', '{\"session_id\":\"child\"}');
            INSERT INTO messages (id, session_id, content, tool_calls) VALUES
                (1, 'main', 'sa-0-abc12345', '');",
        )
        .unwrap();
        let state = Arc::new(test_app_state(format!("http://{addr}"), temp.path()));
        let direct = kanban_response_json(
            resolve_kanban_delegation(State(state.clone()), AxumPath("child".into())).await,
        )
        .await;
        assert_eq!(direct["session_id"], "main");
        assert_eq!(direct["subagent_session_id"], "child");
        assert_eq!(direct["subagent_running"], true);
        let deleg = kanban_response_json(
            resolve_kanban_delegation(State(state.clone()), AxumPath("deleg_abc12345".into())).await,
        )
        .await;
        assert_eq!(deleg["session_id"], "main");
        assert_eq!(deleg["subagent_session_id"], "child");
        let runtime = resolve_kanban_delegation(State(state.clone()), AxumPath("sa-0-abc12345".into())).await;
        assert_eq!(runtime.status(), StatusCode::BAD_REQUEST);
        let invalid = resolve_kanban_delegation(State(state), AxumPath("bad id".into())).await;
        assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn kanban_delegation_resolves_a_runtime_id_from_the_spawn_message() {
        async fn api_session(AxumPath(session_id): AxumPath<String>) -> Response<Body> {
            let session = match session_id.as_str() {
                "only" => serde_json::json!({"id": "only", "source": "subagent", "parent_session_id": "main", "ended_at": null}),
                "batch-a" => serde_json::json!({"id": "batch-a", "source": "subagent", "parent_session_id": "main", "ended_at": 1.0}),
                "batch-b" => serde_json::json!({"id": "batch-b", "source": "subagent", "parent_session_id": "main", "ended_at": 2.0}),
                "writer" => serde_json::json!({"id": "writer", "source": "subagent", "parent_session_id": "main", "ended_at": 3.0}),
                "main" => serde_json::json!({"id": "main", "source": "telegram", "parent_session_id": null, "ended_at": 20.0}),
                _ => return json_error(StatusCode::NOT_FOUND, "session not found"),
            };
            Json(serde_json::json!({"object": "hermes.session", "session": session})).into_response()
        }
        let app = Router::new().route("/api/sessions/{session_id}", get(api_session));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let temp = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute_batch(
            r#"CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                source TEXT,
                parent_session_id TEXT,
                started_at REAL
            );
            CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
            CREATE TABLE messages (
                id INTEGER PRIMARY KEY,
                session_id TEXT,
                content TEXT,
                tool_name TEXT,
                timestamp REAL
            );
            CREATE VIRTUAL TABLE messages_fts USING fts5(content, tool_name, tool_calls);
            INSERT INTO sessions (id, source, parent_session_id, started_at) VALUES
                ('main', 'telegram', '', 90),
                ('only', 'subagent', 'main', 100),
                ('batch-a', 'subagent', 'main', 200),
                ('batch-b', 'subagent', 'main', 200.4),
                ('later', 'subagent', 'main', 400),
                ('writer', 'subagent', 'main', 300);
            INSERT INTO messages (id, session_id, content, tool_name, timestamp) VALUES
                (1, 'main', '{"subagent_ids":["sa-0-only"]}', 'delegate_task', 100.2),
                (2, 'main', '{"subagent_ids":["sa-0-batch","sa-1-batch"]}', 'delegate_task', 200.1),
                (3, 'writer', 'wrote sa-9-writer', 'kanban_edit', 300);
            INSERT INTO messages_fts(rowid, content, tool_name, tool_calls) VALUES
                (1, '{"subagent_ids":["sa-0-only"]}', 'delegate_task', ''),
                (2, '{"subagent_ids":["sa-0-batch","sa-1-batch"]}', 'delegate_task', ''),
                (3, 'wrote sa-9-writer', 'kanban_edit', '');"#,
        )
        .unwrap();
        let state = Arc::new(test_app_state(format!("http://{addr}"), temp.path()));
        let only = kanban_response_json(
            resolve_kanban_delegation(State(state.clone()), AxumPath("sa-0-only".into())).await,
        )
        .await;
        assert_eq!(only["session_id"], "main");
        assert_eq!(only["subagent_session_id"], "only");
        assert_eq!(only["subagent_running"], true);
        let second = kanban_response_json(
            resolve_kanban_delegation(State(state.clone()), AxumPath("sa-1-batch".into())).await,
        )
        .await;
        assert_eq!(second["session_id"], "main");
        assert_eq!(second["subagent_session_id"], "batch-b");
        assert_eq!(second["subagent_running"], false);
        let mentioned = kanban_response_json(
            resolve_kanban_delegation(State(state), AxumPath("sa-9-writer".into())).await,
        )
        .await;
        assert_eq!(mentioned["session_id"], "main");
        assert_eq!(mentioned["subagent_session_id"], "writer");
        assert_eq!(mentioned["subagent_running"], false);
    }
