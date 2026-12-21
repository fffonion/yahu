    #[tokio::test]
    async fn child_message_fetches_are_bounded_and_parallel() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        use tokio::time::{Duration, sleep};

        let active = Arc::new(AtomicUsize::new(0));
        let maximum = Arc::new(AtomicUsize::new(0));
        let items = (0..8).collect::<Vec<_>>();
        let active_for_fetch = active.clone();
        let maximum_for_fetch = maximum.clone();
        let fetched = fetch_child_messages_bounded(items, move |item| {
            let active = active_for_fetch.clone();
            let maximum = maximum_for_fetch.clone();
            async move {
                let current = active.fetch_add(1, Ordering::SeqCst) + 1;
                maximum.fetch_max(current, Ordering::SeqCst);
                sleep(Duration::from_millis(20)).await;
                active.fetch_sub(1, Ordering::SeqCst);
                Ok::<_, anyhow::Error>(vec![serde_json::json!({"item": item})])
            }
        })
        .await
        .unwrap();

        assert_eq!(fetched.len(), 8);
        assert!(maximum.load(Ordering::SeqCst) > 1);
        assert!(maximum.load(Ordering::SeqCst) <= SUBAGENT_SNAPSHOT_CONCURRENCY);
    }

    #[test]
    fn subagent_candidate_sources_include_parent_source_and_legacy_children() {
        assert_eq!(
            subagent_candidate_sources(Some("telegram")),
            vec!["subagent".to_string(), "telegram".to_string()]
        );
        assert_eq!(
            subagent_candidate_sources(Some("subagent")),
            vec!["subagent".to_string()]
        );
        assert_eq!(subagent_candidate_sources(None), vec!["subagent".to_string()]);
    }    #[test]
    fn subagent_projection_reports_task_current_tool_todos_and_summary() {
        let session = serde_json::json!({
            "id": "child-1",
            "parent_session_id": "parent-1",
            "model": "gpt-5.6-sol",
            "started_at": 100.0,
            "last_active": 100.0,
            "ended_at": null,
            "message_count": 6,
            "tool_call_count": 2,
            "api_call_count": 3
        });
        let messages = vec![
            serde_json::json!({"id": 1, "role": "user", "content": "Review the backend", "timestamp": 100.0}),
            serde_json::json!({"id": 2, "role": "assistant", "content": "", "timestamp": 101.0, "tool_calls": [{"id": "todo-1", "function": {"name": "todo", "arguments": "{}"}}]}),
            serde_json::json!({"id": 3, "role": "tool", "tool_name": "todo", "tool_call_id": "todo-1", "timestamp": 101.1, "content": "{\"todos\":[{\"id\":\"inspect\",\"content\":\"Inspect files\",\"status\":\"completed\"},{\"id\":\"test\",\"content\":\"Run tests\",\"status\":\"in_progress\"}]}"}),
            serde_json::json!({"id": 4, "role": "assistant", "content": "", "timestamp": 102.0, "tool_calls": [{"id": "term-1", "function": {"name": "terminal", "arguments": "{\"command\":\"cargo test\"}"}}]}),
            serde_json::json!({"id": 5, "role": "assistant", "content": "Partial review note", "timestamp": 102.5}),
        ];

        let projected = project_subagent_session(Path::new("/nonexistent"), &session, &messages).unwrap();

        assert_eq!(projected.session_id, "child-1");
        assert_eq!(projected.task, "Review the backend");
        assert_eq!(projected.model.as_deref(), Some("gpt-5.6-sol"));
        assert_eq!(projected.status, "running");
        assert_eq!(projected.current_tool.as_deref(), Some("terminal"));
        assert_eq!(projected.todos.len(), 2);
        assert_eq!(projected.todos[1].status, "in_progress");
        assert_eq!(projected.summary.as_deref(), Some("Partial review note"));
        assert_eq!(projected.activity.last().unwrap().tool, "todo");
    }

    #[test]
    fn subagent_projection_prefers_creation_goal_over_compaction_and_follow_up() {
        let session = serde_json::json!({
            "id": "child-compacted",
            "parent_session_id": "parent-1",
            "goal": "Creation-time delegation goal",
            "started_at": 100.0,
            "message_count": 3
        });
        let messages = vec![
            serde_json::json!({
                "role": "user",
                "content": "[CONTEXT COMPACTION — REFERENCE ONLY]\nsummary of the earlier task",
                "timestamp": 200.0
            }),
            serde_json::json!({
                "role": "assistant",
                "content": "Continuing the task",
                "timestamp": 201.0
            }),
            serde_json::json!({
                "role": "user",
                "content": "A later user message must not rename the subagent.",
                "timestamp": 202.0
            }),
        ];

        let projected = project_subagent_session(Path::new("/nonexistent"), &session, &messages).unwrap();

        assert_eq!(projected.task, "Creation-time delegation goal");
    }

    #[test]
    fn subagent_projection_recovers_first_user_from_compacted_history() {
        let temp = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE messages (
                id INTEGER PRIMARY KEY,
                session_id TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT,
                timestamp REAL NOT NULL
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (id, session_id, role, content, timestamp) VALUES
                (1, 'child-history', 'user', 'Creation-time user goal', 100.0),
                (2, 'child-history', 'user', '[CONTEXT COMPACTION — REFERENCE ONLY] summary', 200.0),
                (3, 'child-history', 'user', 'A later user message', 201.0)",
            [],
        )
        .unwrap();
        drop(conn);

        let session = serde_json::json!({
            "id": "child-history",
            "parent_session_id": "parent-1",
            "started_at": 100.0,
            "message_count": 2
        });
        let messages = vec![
            serde_json::json!({
                "role": "user",
                "content": "[CONTEXT COMPACTION — REFERENCE ONLY] summary",
                "timestamp": 200.0
            }),
            serde_json::json!({
                "role": "user",
                "content": "A later user message",
                "timestamp": 201.0
            }),
        ];

        let projected = project_subagent_session(temp.path(), &session, &messages).unwrap();

        assert_eq!(projected.task, "Creation-time user goal");
    }

    #[test]
    fn stale_running_subagent_is_marked_interrupted_without_hermes_changes() {
        let session = serde_json::json!({
            "id": "stale-child",
            "parent_session_id": "parent-1",
            "started_at": 100.0,
            "ended_at": null,
            "message_count": 1
        });
        let messages = vec![serde_json::json!({
            "role": "user",
            "content": "Long task",
            "timestamp": 100.0
        })];
        let projection = project_subagent_session(Path::new("/nonexistent"), &session, &messages).unwrap();
        let projection = mark_stale_running_subagent(projection, Some(100.0), 100.0 + SUBAGENT_STALE_RUNNING_SECONDS);

        assert_eq!(projection.status, "interrupted");
        assert_eq!(projection.ended_at, Some(100.0));
        assert_eq!(projection.current_tool, None);
    }

    #[test]
    fn subagent_context_is_loaded_from_the_matching_parent_delegate_call() {
        let temp = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE messages (
                id INTEGER PRIMARY KEY,
                session_id TEXT NOT NULL,
                role TEXT NOT NULL,
                timestamp REAL NOT NULL,
                tool_calls TEXT
            );",
        )
        .unwrap();
        let calls = serde_json::json!([{
            "function": {
                "name": "delegate_task",
                "arguments": serde_json::json!({
                    "goal": "Review the backend",
                    "context": "Use the read-only architecture checklist."
                }).to_string()
            }
        }]).to_string();
        conn.execute(
            "INSERT INTO messages (id, session_id, role, timestamp, tool_calls) VALUES (1, ?1, 'assistant', 99.0, ?2)",
            rusqlite::params!["parent-1", calls],
        )
        .unwrap();
        drop(conn);

        assert_eq!(
            load_subagent_context(temp.path(), "parent-1", 100.0, "Review the backend").as_deref(),
            Some("Use the read-only architecture checklist.")
        );
    }

    #[test]
    fn subagent_projection_uses_creation_goal_to_find_context_even_with_a_session_preview() {
        let temp = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE messages (
                id INTEGER PRIMARY KEY,
                session_id TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT,
                timestamp REAL NOT NULL,
                tool_calls TEXT
            );",
        )
        .unwrap();
        let calls = serde_json::json!([{
            "function": {
                "name": "delegate_task",
                "arguments": serde_json::json!({
                    "tasks": [{
                        "goal": "Review the backend",
                        "context": "Use the read-only architecture checklist."
                    }]
                }).to_string()
            }
        }]).to_string();
        conn.execute(
            "INSERT INTO messages (id, session_id, role, timestamp, tool_calls) VALUES (1, 'parent-1', 'assistant', 99.0, ?1)",
            [calls],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (id, session_id, role, content, timestamp) VALUES
                (2, 'child-1', 'user', 'Review the backend', 100.0),
                (3, 'child-1', 'user', 'Follow-up must not rename the child', 101.0)",
            [],
        )
        .unwrap();
        drop(conn);

        let session = serde_json::json!({
            "id": "child-1",
            "parent_session_id": "parent-1",
            "preview": "An unrelated preview of the conversation",
            "started_at": 100.0,
            "message_count": 2
        });
        let projected = project_subagent_session(temp.path(), &session, &[]).unwrap();
        assert_eq!(projected.task, "Review the backend");
        assert_eq!(projected.context.as_deref(), Some("Use the read-only architecture checklist."));
    }

    #[test]
    fn persistent_goal_is_loaded_separately_from_subagent_tasks() {
        let temp = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE state_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO state_meta (key, value) VALUES (?1, ?2)",
            rusqlite::params![
                "goal:parent-1",
                serde_json::json!({
                    "goal": "Optimize the interpreter",
                    "status": "active",
                    "turns_used": 4,
                    "max_turns": 20,
                    "last_reason": "More profiling is required",
                    "milestones": [
                        { "turn": 2, "timestamp": 200.0, "verdict": "continue", "reason": "Second result" },
                        { "turn": 4, "timestamp": 400.0, "verdict": "continue", "reason": "Latest result" },
                        { "turn": 1, "timestamp": 100.0, "verdict": "continue", "reason": "First result" }
                    ],
                    "subgoals": ["Keep the script implementation"]
                })
                .to_string()
            ],
        )
        .unwrap();
        drop(conn);

        let goal = load_persistent_goal(temp.path(), "parent-1")
            .unwrap()
            .unwrap();

        assert_eq!(goal.text, "Optimize the interpreter");
        assert_eq!(goal.status, "active");
        assert_eq!(goal.created_at, 0.0);
        assert_eq!(goal.last_turn_at, 0.0);
        assert_eq!(goal.turns_used, 4);
        assert_eq!(goal.max_turns, 20);
        assert_eq!(goal.last_reason.as_deref(), Some("More profiling is required"));
        assert_eq!(goal.subgoals, vec!["Keep the script implementation"]);
        assert!(goal.todos.is_empty());
        assert_eq!(goal.milestones.iter().map(|item| item.turn).collect::<Vec<_>>(), vec![4, 2, 1]);
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute(
            "UPDATE state_meta SET value = ?2 WHERE key = ?1",
            rusqlite::params![
                "goal:parent-1",
                serde_json::json!({
                    "goal": "Optimize the interpreter",
                    "status": "active",
                    "turns_used": 5,
                    "max_turns": 20,
                    "last_turn_at": 500.0,
                    "last_reason": "Fifth result",
                    "subgoals": []
                })
                .to_string()
            ],
        )
        .unwrap();
        drop(conn);
        let updated = load_persistent_goal(temp.path(), "parent-1")
            .unwrap()
            .unwrap();
        assert_eq!(updated.last_turn_at, 500.0);
        assert_eq!(
            updated
                .milestones
                .iter()
                .map(|item| item.turn)
                .collect::<Vec<_>>(),
            vec![5, 4, 2, 1]
        );
        assert!(load_persistent_goal(temp.path(), "child-1").unwrap().is_none());
    }

    #[test]
    fn completed_goal_remains_visible_with_its_time_and_steps() {
        let temp = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE state_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO state_meta (key, value) VALUES (?1, ?2)",
            rusqlite::params![
                "goal:parent-1",
                serde_json::json!({
                    "goal": "Archived completed goal",
                    "status": "done",
                    "created_at": 100.0,
                    "last_turn_at": 400.0,
                    "subgoals": ["Preserve the result"],
                    "milestones": [{ "turn": 2, "timestamp": 250.0, "verdict": "continue", "reason": "Verified progress" }],
                    "turns_used": 3,
                    "max_turns": 20,
                    "last_verdict": "done",
                    "last_reason": "goal satisfied"
                })
                .to_string()
            ],
        )
        .unwrap();
        drop(conn);

        let completed = load_persistent_goal(temp.path(), "parent-1").unwrap().unwrap();
        assert_eq!(completed.status, "done");
        assert_eq!(completed.created_at, 100.0);
        assert_eq!(completed.last_turn_at, 400.0);
        assert_eq!(completed.turns_used, 3);
        assert_eq!(completed.subgoals, ["Preserve the result"]);
        assert_eq!(completed.milestones.iter().map(|item| item.turn).collect::<Vec<_>>(), [3, 2]);
        assert_eq!(completed.milestones[1].reason, "Verified progress");
    }

    #[test]
    fn replacing_a_goal_drops_milestones_from_the_previous_goal_generation() {
        let temp = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE state_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO state_meta (key, value) VALUES (?1, ?2)",
            rusqlite::params![
                "goal:parent-1",
                serde_json::json!({
                    "goal": "Previous goal",
                    "status": "active",
                    "created_at": 100.0,
                    "turns_used": 1,
                    "last_turn_at": 150.0,
                    "last_reason": "Previous result",
                    "milestones": [{
                        "turn": 1,
                        "timestamp": 150.0,
                        "verdict": "continue",
                        "reason": "Previous result"
                    }]
                })
                .to_string()
            ],
        )
        .unwrap();
        drop(conn);

        let previous = load_persistent_goal(temp.path(), "parent-1")
            .unwrap()
            .unwrap();
        assert_eq!(previous.milestones.len(), 1);

        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute(
            "UPDATE state_meta SET value = ?2 WHERE key = ?1",
            rusqlite::params![
                "goal:parent-1",
                serde_json::json!({
                    "goal": "Replacement goal",
                    "status": "active",
                    "created_at": 300.0,
                    "turns_used": 0,
                    "last_turn_at": 0.0
                })
                .to_string()
            ],
        )
        .unwrap();
        drop(conn);

        let replacement = load_persistent_goal(temp.path(), "parent-1")
            .unwrap()
            .unwrap();
        assert_eq!(replacement.text, "Replacement goal");
        assert!(replacement.milestones.is_empty());
    }

    #[tokio::test]
    async fn persistent_goal_todos_are_loaded_from_parent_api_messages() {
        async fn api_session() -> Json<Value> {
            Json(serde_json::json!({
                "session": { "id": "parent-1", "message_count": 3 }
            }))
        }
        async fn api_messages() -> Json<Value> {
            Json(serde_json::json!({
                "messages": [
                    { "role": "assistant", "content": "", "tool_calls": [{ "id": "todo-full", "function": { "name": "todo", "arguments": "{\"todos\":[{\"id\":\"keep\",\"content\":\"Keep this task\",\"status\":\"pending\"},{\"id\":\"current\",\"content\":\"Current main task\",\"status\":\"in_progress\"}]}" } }] },
                    { "role": "tool", "tool_name": "todo", "tool_call_id": "todo-full", "content": "[todo] updated task list" },
                    { "role": "assistant", "content": "", "tool_calls": [{ "id": "todo-merge", "function": { "name": "todo", "arguments": "{\"merge\":true,\"todos\":[{\"id\":\"current\",\"status\":\"completed\"}]}" } }] },
                    { "role": "tool", "tool_name": "todo", "tool_call_id": "todo-merge", "content": "[todo] updated task list" }
                ]
            }))
        }

        let app = Router::new()
            .route("/api/sessions/{session_id}", get(api_session))
            .route("/api/sessions/{session_id}/messages", get(api_messages));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let temp = tempfile::tempdir().unwrap();
        let state = test_app_state(format!("http://{addr}"), temp.path());
        let mut cache = CachedParentTodos::default();

        let todos = fetch_parent_session_todos(&state, "parent-1", 0.0, &mut cache)
            .await
            .unwrap();

        assert_eq!(todos.len(), 2);
        assert_eq!(todos[0].id, "keep");
        assert_eq!(todos[0].status, "pending");
        assert_eq!(todos[1].id, "current");
        assert_eq!(todos[1].content, "Current main task");
        assert_eq!(todos[1].status, "completed");
    }

    #[tokio::test]
    async fn persistent_goal_recovers_native_todo_list_results_from_parent_api() {
        async fn api_session() -> Json<Value> {
            Json(serde_json::json!({"session":{"id":"parent-1","message_count":1}}))
        }
        async fn api_messages() -> Json<Value> {
            let todos = (0..6).map(|i| serde_json::json!({
                "id": format!("task-{i}"), "content": format!("Example task {i}"),
                "status": if i == 0 {"completed"} else {"pending"}
            })).collect::<Vec<_>>();
            Json(serde_json::json!({"object":"list","data":[{
                "role":"tool", "tool_name":"todo_list", "timestamp":200.0,
                "content":serde_json::json!({"todos":todos,"revision":2,"summary":{}}).to_string()
            }],"pagination":{}}))
        }
        let app = Router::new()
            .route("/api/sessions/{session_id}", get(api_session))
            .route("/api/sessions/{session_id}/messages", get(api_messages));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let temp = tempfile::tempdir().unwrap();
        let state = test_app_state(format!("http://{addr}"), temp.path());
        let mut cache = CachedParentTodos::default();
        let todos = fetch_parent_session_todos(&state, "parent-1", 100.0, &mut cache).await.unwrap();
        assert_eq!(todos.len(), 6);
        assert_eq!(todos[0].id, "task-0");
        assert_eq!(todos[0].status, "completed");
        assert_eq!(todos[5].id, "task-5");
    }

    async fn todo_api_state() -> (tempfile::TempDir, Arc<AppState>) {
        async fn api_session() -> Json<Value> {
            Json(serde_json::json!({"session": {"id": "parent-1", "message_count": 1}}))
        }
        async fn api_messages() -> Json<Value> {
            Json(serde_json::json!({"object": "list", "data": [{
                "role": "tool", "tool_name": "todo_list", "timestamp": 200.0,
                "content": serde_json::json!({"todos": [
                    {"id": "plan-1", "content": "Write the plan", "status": "in_progress"}
                ], "revision": 1, "summary": {}}).to_string()
            }], "pagination": {}}))
        }
        let app = Router::new()
            .route("/api/sessions/{session_id}", get(api_session))
            .route("/api/sessions/{session_id}/messages", get(api_messages));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(format!("http://{addr}"), temp.path()));
        (temp, state)
    }

    #[tokio::test]
    async fn session_todos_are_exposed_without_a_goal() {
        let (_temp, state) = todo_api_state().await;
        let response = subagent_snapshot(
            State(state),
            AxumPath("parent-1".to_string()),
            Query(SubagentWindowQuery { before: Some(1_000.0), todos: None }),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        let payload: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(payload["goal"].is_null(), "no goal must be invented");
        assert_eq!(payload["todos"][0]["id"], "plan-1");
        assert_eq!(payload["todos"][0]["content"], "Write the plan");
        assert_eq!(payload["todos"][0]["status"], "in_progress");
    }

    #[tokio::test]
    async fn snapshot_todos_zero_skips_todo_queries() {
        let (_temp, state) = todo_api_state().await;
        let response = subagent_snapshot(
            State(state),
            AxumPath("parent-1".to_string()),
            Query(SubagentWindowQuery { before: Some(1_000.0), todos: Some("0".to_string()) }),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        let payload: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(payload.get("todos").is_none(), "todos=0 must not query or expose the task list");
    }

    #[tokio::test]
    async fn goal_owned_todos_are_not_duplicated_at_the_snapshot_root() {
        let (temp, state) = todo_api_state().await;
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute_batch("CREATE TABLE state_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);").unwrap();
        conn.execute(
            "INSERT INTO state_meta (key, value) VALUES (?1, ?2)",
            rusqlite::params![
                "goal:parent-1",
                serde_json::json!({"goal": "Finish the plan", "status": "active", "turns_used": 1, "max_turns": 5}).to_string()
            ],
        )
        .unwrap();
        drop(conn);

        let response = subagent_snapshot(
            State(state),
            AxumPath("parent-1".to_string()),
            Query(SubagentWindowQuery { before: Some(1_000.0), todos: None }),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        let payload: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(payload["goal"]["todos"][0]["id"], "plan-1");
        assert!(payload.get("todos").is_none(), "the goal panel already owns the plan");
    }

    #[test]
    fn todo_tool_aliases_preserve_argument_merge_and_result_clear() {
        for name in ["todo", "todo_list", "functions.todo", "functions.todo_list"] {
            let messages = vec![
                serde_json::json!({"role":"assistant","tool_calls":[{"function":{"name":name,"arguments":{"todos":[{"id":"task","content":"Example task","status":"pending"}]}}}]}),
                serde_json::json!({"role":"assistant","tool_calls":[{"function":{"name":name,"arguments":{"merge":true,"todos":[{"id":"task","status":"completed"}]}}}]}),
            ];
            let todos = latest_todos(&messages);
            assert_eq!(todos.len(), 1, "alias {name}");
            assert_eq!(todos[0].status, "completed");
            let clear = serde_json::json!({"role":"tool","tool_name":name,"content":"{\"todos\":[],\"revision\":3}"});
            assert_eq!(latest_todos_state(&[clear]), Some(Vec::new()));
        }
    }

    #[tokio::test]
    async fn replacing_a_goal_drops_todos_from_the_previous_goal_generation() {
        async fn api_session() -> Json<Value> {
            Json(serde_json::json!({
                "session": { "id": "parent-1", "message_count": 1 }
            }))
        }
        async fn api_messages() -> Json<Value> {
            Json(serde_json::json!({
                "data": [{
                    "role": "assistant",
                    "timestamp": 100.0,
                    "tool_calls": [{
                        "function": {
                            "name": "todo",
                            "arguments": {
                                "todos": [{
                                    "id": "previous",
                                    "content": "Previous goal task",
                                    "status": "in_progress"
                                }]
                            }
                        }
                    }]
                }]
            }))
        }

        let app = Router::new()
            .route("/api/sessions/{session_id}", get(api_session))
            .route("/api/sessions/{session_id}/messages", get(api_messages));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let temp = tempfile::tempdir().unwrap();
        let state = test_app_state(format!("http://{addr}"), temp.path());
        let mut cache = CachedParentTodos::default();

        let previous = fetch_parent_session_todos(&state, "parent-1", 50.0, &mut cache)
            .await
            .unwrap();
        assert_eq!(previous.len(), 1);

        let replacement = fetch_parent_session_todos(&state, "parent-1", 200.0, &mut cache)
            .await
            .unwrap();
        assert!(replacement.is_empty());
        assert!(cache.todos.is_empty());
    }

    #[test]
    fn preserved_todo_state_seeds_replay_after_compression() {
        let messages = vec![
            serde_json::json!({
                "role": "user",
                "content": "[Your active task list was preserved across context compression]\n- [>] keep. Keep this task (in_progress)\n- [ ] current. Current main task (pending)"
            }),
            serde_json::json!({
                "role": "assistant",
                "tool_calls": [{
                    "function": {
                        "name": "todo",
                        "arguments": "{\"merge\":true,\"todos\":[{\"id\":\"current\",\"status\":\"completed\"}]}"
                    }
                }]
            }),
            serde_json::json!({
                "role": "tool",
                "tool_name": "todo",
                "content": "[todo] updated task list"
            }),
        ];

        let todos = latest_todos(&messages);
        assert_eq!(todos.len(), 2);
        assert_eq!(todos[0].id, "keep");
        assert_eq!(todos[0].status, "in_progress");
        assert_eq!(todos[1].id, "current");
        assert_eq!(todos[1].content, "Current main task");
        assert_eq!(todos[1].status, "completed");
    }

    #[test]
    fn compacted_goal_todos_are_available_when_the_api_window_has_no_todo_state() {
        let api_messages = vec![serde_json::json!({
            "role": "user",
            "timestamp": 300.0,
            "content": "Continue"
        })];
        let local_messages = vec![serde_json::json!({
            "role": "user",
            "timestamp": 200.0,
            "content": "[Your active task list was preserved across context compression]\n- [>] implementation. Complete the implementation (in_progress)\n- [ ] report. Write the report (pending)"
        })];

        assert!(latest_todos_state_since(&api_messages, 100.0).is_none());
        let todos = latest_todos_state_since(&local_messages, 100.0).unwrap();
        assert_eq!(todos.len(), 2);
        assert_eq!(todos[0].id, "implementation");
        assert_eq!(todos[1].id, "report");
    }

    #[test]
    fn local_goal_todo_history_includes_compacted_preserved_state() {
        let temp = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE messages (
                id INTEGER PRIMARY KEY,
                session_id TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT,
                tool_call_id TEXT,
                tool_calls TEXT,
                tool_name TEXT,
                timestamp REAL NOT NULL,
                token_count INTEGER,
                finish_reason TEXT,
                reasoning TEXT,
                reasoning_content TEXT,
                active INTEGER NOT NULL DEFAULT 1,
                compacted INTEGER NOT NULL DEFAULT 0
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (session_id, role, content, timestamp, active, compacted) VALUES (?1, 'user', ?2, 200.0, 0, 1)",
            rusqlite::params![
                "parent-1",
                "[Your active task list was preserved across context compression]\n- [>] implementation. Complete the implementation (in_progress)"
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (session_id, role, tool_name, content, timestamp) VALUES (?1, 'tool', 'todo_list', ?2, 250.0)",
            rusqlite::params!["parent-1", serde_json::json!({"todos":[{"id":"implementation","content":"Complete the implementation","status":"completed"}],"revision":2}).to_string()],
        ).unwrap();
        drop(conn);
        let state = test_app_state("http://127.0.0.1:1".to_string(), temp.path());

        let messages = fetch_local_goal_todo_messages(&state, "parent-1", 100.0)
            .unwrap()
            .unwrap();
        let todos = latest_todos_state_since(&messages, 100.0).unwrap();
        assert_eq!(todos.len(), 1);
        assert_eq!(todos[0].id, "implementation");
        assert_eq!(todos[0].status, "completed");
    }

    #[test]
    fn explicit_empty_api_todo_state_does_not_request_a_history_fallback() {
        let api_messages = vec![serde_json::json!({
            "role": "assistant",
            "timestamp": 300.0,
            "tool_calls": [{"function": {"name": "todo", "arguments": {"todos": []}}}]
        })];

        assert_eq!(latest_todos_state_since(&api_messages, 100.0), Some(Vec::new()));
    }

    #[test]
    fn todo_merge_deduplicates_incoming_ids_before_applying_updates() {
        let messages = vec![
            serde_json::json!({
                "role": "assistant",
                "tool_calls": [{"function": {"name": "todo", "arguments": {
                    "todos": [{"id": "task", "content": "Original", "status": "pending"}]
                }}}]
            }),
            serde_json::json!({
                "role": "assistant",
                "tool_calls": [{"function": {"name": "todo", "arguments": {
                    "merge": true,
                    "todos": [
                        {"id": "task", "content": "Discarded duplicate", "status": "in_progress"},
                        {"id": "task", "status": "completed"}
                    ]
                }}}]
            }),
        ];

        let todos = latest_todos(&messages);
        assert_eq!(todos.len(), 1);
        assert_eq!(todos[0].content, "Original");
        assert_eq!(todos[0].status, "completed");
    }

    #[test]
    fn todo_merge_never_grows_a_full_projection_past_its_bound() {
        let initial = (0..100)
            .map(|index| serde_json::json!({
                "id": format!("task-{index}"),
                "content": format!("Task {index}"),
                "status": "pending"
            }))
            .collect::<Vec<_>>();
        let messages = vec![
            serde_json::json!({
                "role": "assistant",
                "tool_calls": [{"function": {"name": "todo", "arguments": {"todos": initial}}}]
            }),
            serde_json::json!({
                "role": "assistant",
                "tool_calls": [{"function": {"name": "todo", "arguments": {
                    "merge": true,
                    "todos": [
                        {"id": "overflow-a", "content": "Must be omitted", "status": "pending"},
                        {"id": "task-99", "status": "completed"},
                        {"id": "overflow-b", "content": "Must also be omitted", "status": "pending"}
                    ]
                }}}]
            }),
        ];

        let todos = latest_todos(&messages);
        assert_eq!(todos.len(), 100);
        assert_eq!(todos.last().unwrap().id, "task-99");
        assert_eq!(todos.last().unwrap().status, "completed");
        assert!(!todos.iter().any(|todo| todo.id.starts_with("overflow-")));
    }

    #[test]
    fn subagent_projection_does_not_expose_tool_arguments_or_results() {
        let session = serde_json::json!({
            "id": "child-secret",
            "parent_session_id": "parent-1",
            "started_at": 100.0,
            "ended_at": null
        });
        let messages = vec![
            serde_json::json!({"role": "user", "content": "Check auth"}),
            serde_json::json!({"role": "assistant", "tool_calls": [{"id": "term-1", "function": {"name": "terminal", "arguments": "{\"command\":\"curl -H Authorization:secret\"}"}}]}),
            serde_json::json!({"role": "tool", "tool_name": "terminal", "tool_call_id": "term-1", "content": "API_KEY=secret-value", "timestamp": 101.0}),
        ];

        let projected = project_subagent_session(Path::new("/nonexistent"), &session, &messages).unwrap();
        let encoded = serde_json::to_string(&projected).unwrap();

        assert!(!encoded.contains("Authorization:secret"));
        assert!(!encoded.contains("secret-value"));
        assert_eq!(projected.activity[0].tool, "terminal");
    }

    #[test]
    fn api_transcript_discovers_batch_children_without_model_config() {
        let known_ids = ["parent", "child-a", "child-b", "child-c", "proc-id"]
            .into_iter()
            .map(str::to_string)
            .collect::<HashSet<_>>();
        let messages = vec![
            serde_json::json!({
                "session_id": "parent",
                "role": "assistant",
                "tool_calls": [{"id": "call-1", "function": {"name": "delegate_task"}}]
            }),
            serde_json::json!({
                "session_id": "parent",
                "role": "tool",
                "tool_call_id": "call-1",
                "content": "{\"results\":[{\"session_id\":\"child-a\"}],\"process\":{\"session_id\":\"proc-id\"},\"subagent_ids\":[\"child-c\"]}"
            }),
            serde_json::json!({
                "session_id": "parent",
                "role": "assistant",
                "content": "{\"results\":[{\"session_id\":\"child-b\"}]}"
            }),
        ];

        let child_ids = delegate_child_ids_from_messages(&messages, &known_ids, "parent");

        assert_eq!(
            child_ids,
            HashSet::from(["child-a".to_string(), "child-b".to_string(), "child-c".to_string()])
        );
    }

    #[test]
    fn api_goal_preview_discovers_a_truncated_inherited_source_child_without_crossing_continuations() {
        let goal = "Implement the already-RED authority-safe ChannelData PendPush/EngineChannelWrite internal executor now, update tests, verify and commit. No broad survey, no production activation, no push.";
        let preview = format!("{}...", &goal[..60]);
        let messages = vec![serde_json::json!({
            "role": "assistant",
            "timestamp": 100.0,
            "tool_calls": [{
                "id": "call-1",
                "function": {
                    "name": "delegate_task",
                    "arguments": serde_json::json!({"goal": goal}).to_string()
                }
            }]
        })];
        let sessions = vec![
            serde_json::json!({"id": "parent", "source": "telegram"}),
            serde_json::json!({
                "id": "inherited-child",
                "source": "telegram",
                "parent_session_id": "parent",
                "preview": preview
            }),
            serde_json::json!({
                "id": "ordinary-continuation",
                "source": "telegram",
                "parent_session_id": "parent",
                "preview": "Continue the conversation"
            }),
        ];

        let child_ids = delegate_child_ids_from_goal_previews(&messages, &sessions, "parent");

        assert_eq!(child_ids, HashSet::from(["inherited-child".to_string()]));
    }

    #[test]
    fn api_discovered_child_lineage_marks_only_descendants() {
        let mut sessions = vec![
            serde_json::json!({"id": "child", "source": "telegram", "parent_session_id": "parent"}),
            serde_json::json!({"id": "grandchild", "source": "telegram", "parent_session_id": "child"}),
            serde_json::json!({"id": "ordinary", "source": "telegram", "parent_session_id": "parent"}),
        ];
        let direct_ids = HashSet::from(["child".to_string()]);

        mark_api_discovered_subagents(&mut sessions, &direct_ids);

        assert!(is_subagent_session(&sessions[0]));
        assert!(is_subagent_session(&sessions[1]));
        assert!(!is_subagent_session(&sessions[2]));
    }

    #[test]
    fn delegate_marker_identifies_children_that_inherit_parent_source() {
        let object_config = serde_json::json!({
            "source": "telegram",
            "model_config": {"_delegate_from": "parent"},
        });
        let encoded_config = serde_json::json!({
            "source": "telegram",
            "model_config": "{\"_delegate_from\":\"parent\"}",
        });
        let ordinary_session = serde_json::json!({"source": "telegram"});

        assert!(is_subagent_session(&object_config));
        assert!(is_subagent_session(&encoded_config));
        assert!(!is_subagent_session(&ordinary_session));
    }

    #[test]
    fn visible_subagent_sessions_include_children_of_every_chat_family_segment() {
        let window_end = 500_000.0;
        let family_roots = HashSet::from([
            "canonical-root".to_string(),
            "latest-continuation".to_string(),
        ]);
        let sessions = vec![serde_json::json!({
            "id": "latest-delegation",
            "source": "subagent",
            "parent_session_id": "latest-continuation",
            "started_at": window_end - 1.0,
            "ended_at": window_end
        })];

        let visible = select_visible_subagent_sessions_for_parents(&family_roots, &sessions, window_end, false);

        assert_eq!(
            visible
                .iter()
                .filter_map(|session| string_field(session, "id"))
                .collect::<Vec<_>>(),
            vec!["latest-delegation"]
        );
    }

    #[test]
    fn visible_subagent_sessions_apply_the_ten_item_display_limit() {
        let window_end = 500_000.0;
        let sessions = (0..44)
            .map(|index| {
                serde_json::json!({
                    "id": format!("batch-{index}"),
                    "source": "subagent",
                    "parent_session_id": "parent",
                    "started_at": window_end - f64::from(index),
                    "ended_at": window_end - f64::from(index) + 0.5,
                })
            })
            .collect::<Vec<_>>();

        let visible = select_visible_subagent_sessions("parent", &sessions, window_end);

        assert_eq!(visible.len(), 10);
    }

    #[test]
    fn visible_subagent_sessions_keep_an_old_running_child_visible() {
        let window_end = 200_000.0;
        let mut sessions = vec![serde_json::json!({
            "id": "old-running",
            "parent_session_id": "parent",
            "started_at": window_end - SUBAGENT_LOOKBACK_SECONDS - 1.0,
            "ended_at": null
        })];
        sessions.extend((0..12).map(|index| serde_json::json!({
            "id": format!("completed-{index}"), "parent_session_id": "parent",
            "started_at": window_end - 100.0 - f64::from(index), "ended_at": window_end - 1.0,
        })));

        let visible = select_visible_subagent_sessions("parent", &sessions, window_end);

        let ids: Vec<_> = visible.iter().filter_map(|session| string_field(session, "id")).collect();
        assert_eq!(ids, std::iter::once("old-running".to_owned()).chain((0..9).map(|index| format!("completed-{index}"))).collect::<Vec<_>>());
    }

    #[test]
    fn visible_subagent_sessions_order_completed_rows_by_finish_time_descending() {
        // Trigger order (started_at) diverges from finish order (ended_at):
        // `old` started first but finished last; `new` started last but finished first.
        let window_end = 500_000.0;
        let sessions = vec![
            serde_json::json!({"id": "old", "parent_session_id": "parent", "started_at": window_end - 300.0, "ended_at": window_end - 10.0}),
            serde_json::json!({"id": "new", "parent_session_id": "parent", "started_at": window_end - 100.0, "ended_at": window_end - 200.0}),
            serde_json::json!({"id": "middle", "parent_session_id": "parent", "started_at": window_end - 200.0, "ended_at": window_end - 100.0}),
        ];

        let visible = select_visible_subagent_sessions("parent", &sessions, window_end);
        let ids = visible.iter().filter_map(|session| string_field(session, "id")).collect::<Vec<_>>();

        // Finish order (ended_at desc): old(w-10) > middle(w-100) > new(w-200).
        assert_eq!(ids, vec!["old", "middle", "new"]);
    }

    #[test]
    fn visible_subagent_sessions_follow_the_backward_48_hour_window_with_a_ten_item_cap() {
        assert_eq!(SUBAGENT_LOOKBACK_SECONDS, 172_800.0);
        let window_end = 200_000.0;
        let mut sessions = (0..12)
            .map(|index| serde_json::json!({
                "id": format!("root-{index}"),
                "parent_session_id": "parent",
                "started_at": window_end - f64::from(index) * 100.0,
                "ended_at": window_end - f64::from(index) * 50.0
            }))
            .collect::<Vec<_>>();
        sessions.extend([
            serde_json::json!({"id": "nested", "parent_session_id": "root-0", "started_at": window_end - 25.0, "ended_at": window_end - 10.0}),
            serde_json::json!({"id": "future", "parent_session_id": "parent", "started_at": window_end + 0.1, "ended_at": null}),
            serde_json::json!({"id": "old-completed", "parent_session_id": "parent", "started_at": window_end - 13.0 * 60.0 * 60.0, "ended_at": window_end - 12.0 * 60.0 * 60.0}),
            serde_json::json!({"id": "too-old", "parent_session_id": "parent", "started_at": window_end - SUBAGENT_LOOKBACK_SECONDS - 0.1, "ended_at": window_end}),
            serde_json::json!({"id": "other", "parent_session_id": "another", "started_at": window_end - 1.0, "ended_at": null}),
        ]);

        let visible = select_visible_subagent_sessions("parent", &sessions, window_end);
        let ids = visible
            .iter()
            .filter_map(|item| item.get("id").and_then(Value::as_str))
            .collect::<Vec<_>>();

        assert_eq!(visible.len(), 10);
        assert_eq!(
            ids,
            vec!["root-0", "nested", "root-1", "root-2", "root-3", "root-4", "root-5", "root-6", "root-7", "root-8"],
        );
        assert!(!ids.contains(&"old-completed"));
        assert!(!ids.contains(&"future"));
        assert!(!ids.contains(&"too-old"));
        assert!(!ids.contains(&"other"));
        assert!(visible.iter().all(|item| {
            let started_at = number_field(item, "started_at").unwrap();
            started_at >= window_end - SUBAGENT_LOOKBACK_SECONDS && started_at <= window_end
        }));
    }

    #[test]
    fn visible_subagent_sessions_include_both_time_window_boundaries() {
        let window_end = 500_000.0;
        let sessions = vec![
            serde_json::json!({"id": "at-start", "parent_session_id": "parent", "started_at": window_end - SUBAGENT_LOOKBACK_SECONDS}),
            serde_json::json!({"id": "at-end", "parent_session_id": "parent", "started_at": window_end}),
            serde_json::json!({"id": "before-start", "parent_session_id": "parent", "started_at": window_end - SUBAGENT_LOOKBACK_SECONDS - 1.0, "ended_at": window_end - 0.5}),
            serde_json::json!({"id": "after-end", "parent_session_id": "parent", "started_at": window_end + 1.0}),
        ];

        let visible = select_visible_subagent_sessions("parent", &sessions, window_end);
        let ids = visible
            .iter()
            .filter_map(|item| item.get("id").and_then(Value::as_str))
            .collect::<Vec<_>>();

        assert_eq!(ids, vec!["at-end", "at-start"]);
    }

    #[test]
    fn visible_subagent_sessions_use_api_lineage_when_an_intermediate_parent_is_on_an_older_page() {
        let window_end = 500_000.0;
        let sessions = vec![serde_json::json!({
            "id": "nested-visible",
            "parent_session_id": "older-parent-not-in-page",
            "_lineage_root_id": "parent",
            "started_at": window_end - 10.0
        })];

        let visible = select_visible_subagent_sessions("parent", &sessions, window_end);

        assert_eq!(visible.len(), 1);
        assert_eq!(string_field(&visible[0], "id").as_deref(), Some("nested-visible"));
    }

    #[tokio::test]
    async fn subagent_missing_intermediate_ancestor_is_resolved_through_the_api() {
        async fn api_session(AxumPath(id): AxumPath<String>) -> Json<Value> {
            assert_eq!(id, "older-parent");
            Json(serde_json::json!({
                "session": {
                    "id": "older-parent",
                    "parent_session_id": "parent",
                    "started_at": 300_000.0,
                    "last_active": 300_100.0,
                    "ended_at": 300_200.0
                }
            }))
        }

        let app = Router::new().route("/api/sessions/{id}", get(api_session));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let temp = tempfile::tempdir().unwrap();
        let state = test_app_state(format!("http://{addr}"), temp.path());
        let mut sessions = vec![serde_json::json!({
            "id": "nested-visible",
            "parent_session_id": "older-parent",
            "_yahu_api_discovered_subagent": true,
            "started_at": 490_000.0,
            "last_active": 490_100.0
        })];

        resolve_missing_subagent_ancestors(&state, &mut sessions, "parent", 500_000.0).await.unwrap();
        let visible = select_visible_subagent_sessions("parent", &sessions, 500_000.0);

        assert_eq!(visible.len(), 1);
        assert_eq!(string_field(&visible[0], "id").as_deref(), Some("nested-visible"));
    }

    #[tokio::test]
    async fn subagent_ancestor_resolution_skips_undiscovered_candidates() {
        async fn api_session(
            State(counter): State<Arc<std::sync::atomic::AtomicUsize>>,
            AxumPath(id): AxumPath<String>,
        ) -> Json<Value> {
            counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Json(serde_json::json!({"session": {"id": id}}))
        }

        let counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let app = Router::new().route("/api/sessions/{id}", get(api_session)).with_state(counter.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let temp = tempfile::tempdir().unwrap();
        let state = test_app_state(format!("http://{addr}"), temp.path());
        let mut sessions = vec![serde_json::json!({
            "id": "undiscovered",
            "parent_session_id": "missing-parent",
            "started_at": 490_000.0,
            "last_active": 490_100.0
        })];

        resolve_missing_subagent_ancestors(&state, &mut sessions, "parent", 500_000.0).await.unwrap();
        let visible = select_visible_subagent_sessions("parent", &sessions, 500_000.0);

        assert!(visible.is_empty());
        assert_eq!(counter.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn parent_message_scan_pages_back_to_the_window_and_stops() {
        async fn api_messages(
            State(offsets): State<Arc<std::sync::Mutex<Vec<usize>>>>,
            Query(query): Query<HashMap<String, String>>,
        ) -> Json<Value> {
            assert_eq!(query.get("order").map(String::as_str), Some("latest"));
            let offset = query.get("offset").and_then(|value| value.parse::<usize>().ok()).unwrap_or(0);
            offsets.lock().unwrap().push(offset);
            let data = if offset == 0 {
                (0..SUBAGENT_PARENT_MESSAGE_PAGE_SIZE).map(|index| serde_json::json!({
                    "id": 2_000 + index,
                    "timestamp": 700_000.0 + index as f64
                })).collect::<Vec<_>>()
            } else {
                (0..120).map(|index| serde_json::json!({
                    "id": index,
                    "timestamp": 400_000.0 + index as f64
                })).collect::<Vec<_>>()
            };
            Json(serde_json::json!({"data": data}))
        }

        let offsets = Arc::new(std::sync::Mutex::new(Vec::new()));
        let app = Router::new().route("/api/sessions/{id}/messages", get(api_messages)).with_state(offsets.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let temp = tempfile::tempdir().unwrap();
        let state = test_app_state(format!("http://{addr}"), temp.path());

        let messages = fetch_recent_parent_messages(&state, "parent", 500_000.0).await.unwrap();

        assert_eq!(*offsets.lock().unwrap(), vec![0, SUBAGENT_PARENT_MESSAGE_PAGE_SIZE]);
        assert_eq!(messages.len(), SUBAGENT_PARENT_MESSAGE_PAGE_SIZE + 120);
    }

    #[tokio::test]
    async fn parent_message_scan_stops_at_the_window_boundary() {
        async fn api_messages(
            State(offsets): State<Arc<std::sync::Mutex<Vec<usize>>>>,
            Query(query): Query<HashMap<String, String>>,
        ) -> Json<Value> {
            let offset = query.get("offset").and_then(|value| value.parse::<usize>().ok()).unwrap_or(0);
            offsets.lock().unwrap().push(offset);
            let data = (0..SUBAGENT_PARENT_MESSAGE_PAGE_SIZE).map(|index| serde_json::json!({
                "id": 3_000 + index,
                "timestamp": 450_000.0 + index as f64
            })).collect::<Vec<_>>();
            Json(serde_json::json!({"data": data}))
        }

        let offsets = Arc::new(std::sync::Mutex::new(Vec::new()));
        let app = Router::new().route("/api/sessions/{id}/messages", get(api_messages)).with_state(offsets.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let temp = tempfile::tempdir().unwrap();
        let state = test_app_state(format!("http://{addr}"), temp.path());

        let messages = fetch_recent_parent_messages(&state, "parent", 500_000.0).await.unwrap();

        assert_eq!(*offsets.lock().unwrap(), vec![0]);
        assert_eq!(messages.len(), SUBAGENT_PARENT_MESSAGE_PAGE_SIZE);
    }

    #[tokio::test]
    async fn subagent_snapshot_finds_indexed_children_omitted_from_upstream_lists() {
        async fn api_list() -> Json<Value> {
            Json(serde_json::json!({"data": [], "has_more": false}))
        }
        async fn api_session(
            State(missing_activity): State<Arc<std::sync::atomic::AtomicBool>>,
            AxumPath(id): AxumPath<String>,
        ) -> Json<Value> {
            assert!(matches!(id.as_str(), "parent" | "hidden-child"));
            let activity = if missing_activity.load(std::sync::atomic::Ordering::Relaxed) { Value::Null } else { serde_json::json!(700_099.0) };
            Json(serde_json::json!({"session": {
                "id": id, "source": "telegram",
                "parent_session_id": if id == "parent" { None } else { Some("parent") },
                "is_internal_child": id == "hidden-child",
                "started_at": if id == "parent" { 1.0 } else { 700_010.0 },
                "last_active": activity, "message_count": 1
            }}))
        }
        async fn api_messages(AxumPath(id): AxumPath<String>) -> Json<Value> {
            let data = if id == "hidden-child" {
                vec![serde_json::json!({"id": 10, "role": "user", "content": "Indexed child task", "timestamp": 700_010.0})]
            } else { Vec::new() };
            Json(serde_json::json!({"data": data}))
        }
        let missing_activity = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let app = Router::new()
            .route("/api/sessions", get(api_list))
            .route("/api/sessions/{id}", get(api_session))
            .route("/api/sessions/{id}/messages", get(api_messages))
            .with_state(missing_activity.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let temp = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute_batch("CREATE TABLE sessions (
            id TEXT PRIMARY KEY, parent_session_id TEXT, source TEXT, started_at REAL, ended_at REAL
        );
        CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
        INSERT INTO sessions VALUES ('parent', NULL, 'telegram', 1, NULL);
        INSERT INTO sessions VALUES ('hidden-child', 'parent', 'telegram', 700010, NULL);
        INSERT INTO sessions VALUES ('unrelated-child', 'other-parent', 'telegram', 700020, NULL);
        INSERT INTO sessions VALUES ('future-child', 'parent', 'telegram', 900000, NULL);").unwrap();
        drop(conn);
        let state = test_app_state(format!("http://{addr}"), temp.path());
        let mut cache = HashMap::new();
        let projected = fetch_subagent_projection_snapshot(&state, "parent", 700_100.0, false, &mut cache).await.unwrap();
        assert_eq!(projected.len(), 1);
        assert_eq!(projected[0].session_id, "hidden-child");
        assert_eq!(projected[0].status, "running");
        missing_activity.store(true, std::sync::atomic::Ordering::Relaxed);
        let projected = fetch_subagent_projection_snapshot(&state, "parent", 701_100.0, false, &mut cache).await.unwrap();
        assert_eq!(projected[0].status, "interrupted");
        assert_eq!(projected[0].ended_at, Some(700_010.0));
    }

    #[test]
    fn indexed_subagent_discovery_skips_databases_without_the_parent_index() {
        let temp = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute_batch("CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT, started_at REAL);
            INSERT INTO sessions VALUES ('child', 'parent', 700010);").unwrap();
        drop(conn);
        assert!(load_indexed_subagent_session_ids(temp.path(), &HashSet::from(["parent".to_string()]), 700_000.0, 700_100.0).unwrap().is_none());
    }

    #[test]
    fn indexed_subagent_discovery_bounds_nested_lineage_and_deduplicates_roots() {
        let temp = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute_batch("CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT, started_at REAL, ended_at REAL);
            CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
            INSERT INTO sessions VALUES ('child', 'parent', 700010, NULL);
            INSERT INTO sessions VALUES ('grandchild', 'child', 700020, NULL);
            INSERT INTO sessions VALUES ('old', 'parent', 600000, 600001);
            INSERT INTO sessions VALUES ('future', 'parent', 900000, NULL);
            INSERT INTO sessions VALUES ('unrelated', 'other-parent', 700030, NULL);").unwrap();
        drop(conn);
        let roots = HashSet::from(["parent".to_string(), "child".to_string()]);
        let ids = load_indexed_subagent_session_ids(temp.path(), &roots, 700_000.0, 700_100.0).unwrap().unwrap();
        assert_eq!(ids.len(), 2);
        assert_eq!(ids.into_iter().collect::<HashSet<_>>(), HashSet::from(["child".to_string(), "grandchild".to_string()]));
    }

    #[test]
    fn indexed_subagent_discovery_preserves_old_running_children_and_their_descendants() {
        let temp = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute_batch("CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT, started_at REAL, ended_at REAL);
            CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
            INSERT INTO sessions VALUES ('old-running', 'parent', 100, NULL);
            INSERT INTO sessions VALUES ('current-grandchild', 'old-running', 700010, NULL);
            INSERT INTO sessions VALUES ('old-completed', 'parent', 100, 200);").unwrap();
        drop(conn);
        let ids = load_indexed_subagent_session_ids(temp.path(), &HashSet::from(["parent".to_string()]), 700_000.0, 700_100.0).unwrap().unwrap();
        assert_eq!(ids.into_iter().collect::<HashSet<_>>(), HashSet::from(["old-running".to_string(), "current-grandchild".to_string()]));
    }

    #[test]
    fn indexed_subagent_discovery_enforces_its_candidate_budget() {
        let temp = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute_batch("CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT, started_at REAL, ended_at REAL);
            CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);").unwrap();
        for index in 0..=SUBAGENT_ANCESTOR_RESOLUTION_LIMIT {
            conn.execute("INSERT INTO sessions VALUES (?1, 'parent', 700010, NULL)", [format!("child-{index}")]).unwrap();
        }
        drop(conn);
        let result = load_indexed_subagent_session_ids(temp.path(), &HashSet::from(["parent".to_string()]), 700_000.0, 700_100.0);
        assert!(result.unwrap_err().to_string().contains("candidate safety limit"));
    }

    #[tokio::test]
    async fn busy_indexed_lineage_fetches_details_only_for_eligible_top_children() {
        let api_calls = Arc::new(std::sync::Mutex::new(Vec::new()));
        let detail_calls = api_calls.clone();
        let app = Router::new()
            .route("/api/sessions/{id}", get(move |AxumPath(id): AxumPath<String>| {
                let detail_calls = detail_calls.clone();
                async move {
                    detail_calls.lock().unwrap().push(id.clone());
                    let running = id == "long-running";
                    let started = id.strip_prefix("complete-").and_then(|i| i.parse::<f64>().ok())
                        .map(|i| 690_000.0 + i).unwrap_or(if running { 100.0 } else { 699_995.0 });
                    let parent = if id == "nested" { "bridge" } else { "parent" };
                    Json(serde_json::json!({"session": {
                        "id": id, "source": "telegram", "is_internal_child": true,
                        "parent_session_id": parent, "started_at": started,
                        "ended_at": (!running).then_some(699_998.0),
                        "end_reason": (!running).then_some("completed"), "message_count": 1
                    }}))
                }
            }))
            .route("/api/sessions/{id}/messages", get(|| async {
                Json(serde_json::json!({"data":[{"role":"user","content":"Test task","timestamp":699_997.0}]}))
            }));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let temp = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute_batch(r#"CREATE TABLE sessions (
                id TEXT PRIMARY KEY, parent_session_id TEXT, started_at REAL, ended_at REAL,
                source TEXT, end_reason TEXT, model_config TEXT
            );
            CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
            CREATE TABLE messages (session_id TEXT, timestamp REAL);
            CREATE INDEX idx_messages_session ON messages(session_id, timestamp);
            INSERT INTO sessions VALUES ('parent', NULL, 1, NULL, 'telegram', NULL, NULL);
            INSERT INTO sessions VALUES ('bridge', 'parent', 699990, 699993, 'telegram', 'session_switch', NULL);
            INSERT INTO sessions VALUES ('continuation', 'bridge', 699996, NULL, 'telegram', NULL, '{"_delegate_from":"bridge"}');
            INSERT INTO sessions VALUES ('nested', 'bridge', 699995, 699998, 'subagent', 'completed', NULL);
            INSERT INTO sessions VALUES ('long-running', 'parent', 100, NULL, 'telegram', NULL, '{"_delegate_from":"parent"}');
            INSERT INTO sessions VALUES ('stale-open', 'parent', 200, NULL, 'telegram', NULL, '{"_delegate_from":"parent"}');
            INSERT INTO messages VALUES ('long-running', 699997), ('stale-open', 201);
            WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i < 249)
            INSERT INTO sessions SELECT printf('complete-%03d',i), 'parent', 690000+i, 690001+i, 'telegram', 'completed', '{"_delegate_from":"parent"}' FROM n;
            WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i < 499)
            INSERT INTO sessions SELECT 'unrelated-'||i, 'other', 699997, 699998, 'subagent', 'completed', NULL FROM n;"#).unwrap();
        drop(conn);
        let state = test_app_state(format!("http://{addr}"), temp.path());
        let projected = fetch_subagent_projection_snapshot(&state, "parent", 700_000.0, false, &mut HashMap::new()).await.unwrap();
        let expected = ["long-running", "nested", "complete-249", "complete-248", "complete-247", "complete-246", "complete-245", "complete-244", "complete-243", "complete-242"];
        assert_eq!(projected.iter().map(|row| row.session_id.as_str()).collect::<Vec<_>>(), expected);
        assert_eq!(projected[0].status, "running");
        {
            let calls = api_calls.lock().unwrap();
            // Details are fetched for the finish-time candidate pool (bounded by
            // SUBAGENT_CANDIDATE_LIMIT), then the display is cut to the visible
            // limit. Allow the candidate pool to be larger than the shown rows.
            assert!(calls.len() >= expected.len());
            assert!(calls.len() <= SUBAGENT_CANDIDATE_LIMIT);
            assert!(calls.iter().all(|id| id.starts_with("complete-") || id == "nested" || id == "long-running"));
        }
        for (before, first) in [(690_100.0, "complete-100"), (690_200.0, "complete-200")] {
            let response = subagent_snapshot(
                State(Arc::new(test_app_state(format!("http://{addr}"), temp.path()))),
                AxumPath("parent".to_string()),
                Query(SubagentWindowQuery { before: Some(before), todos: None }),
            ).await;
            let body = axum::body::to_bytes(response.into_body(), 256 * 1024).await.unwrap();
            let payload: Value = serde_json::from_slice(&body).unwrap();
            assert!(payload["error"].is_null(), "{}", payload["error"]);
            let rows = payload["subagents"].as_array().unwrap();
            assert_eq!(rows.len(), 10);
            assert_eq!(rows[0]["session_id"], first);
            assert!(rows.iter().all(|row| {
                let started = row["started_at"].as_f64().unwrap();
                (before - 48.0 * 3600.0..=before).contains(&started)
            }));
        }
    }

    #[tokio::test]
    async fn indexed_lineage_keeps_early_start_late_finish_in_ten_display_rows() {
        // Trigger order (started_at) runs opposite to finish order (ended_at):
        // finish-00 started earliest but finished latest, finish-14 the reverse.
        // The displayed ten must be the ten latest-finished children, so an
        // early-started but late-finished delegation must not be dropped at the
        // pre-sort candidate cut.
        let api_calls = Arc::new(std::sync::Mutex::new(Vec::new()));
        let detail_calls = api_calls.clone();
        let app = Router::new()
            .route("/api/sessions/{id}", get(move |AxumPath(id): AxumPath<String>| {
                let detail_calls = detail_calls.clone();
                async move {
                    detail_calls.lock().unwrap().push(id.clone());
                    let n: f64 = id.strip_prefix("finish-").and_then(|i| i.parse().ok()).unwrap();
                    Json(serde_json::json!({"session": {
                        "id": id, "source": "telegram", "is_internal_child": true,
                        "parent_session_id": "parent",
                        "started_at": 690_000.0 + n,
                        "ended_at": 700_000.0 - n * 10.0,
                        "end_reason": "completed", "message_count": 1
                    }}))
                }
            }))
            .route("/api/sessions/{id}/messages", get(|| async {
                Json(serde_json::json!({"data":[{"role":"user","content":"Test task","timestamp":699_997.0}]}))
            }));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let temp = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute_batch(r#"CREATE TABLE sessions (
                id TEXT PRIMARY KEY, parent_session_id TEXT, started_at REAL, ended_at REAL,
                source TEXT, end_reason TEXT, model_config TEXT);
            CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
            CREATE TABLE messages (session_id TEXT, timestamp REAL);
            CREATE INDEX idx_messages_session ON messages(session_id, timestamp);
            INSERT INTO sessions VALUES ('parent', NULL, 1, NULL, 'telegram', NULL, NULL);"#).unwrap();
        // finish-00..finish-14: started_at ascending, ended_at descending.
        for n in 0..15 {
            conn.execute(
                "INSERT INTO sessions VALUES (?1, 'parent', ?2, ?3, 'telegram', 'completed', '{\"_delegate_from\":\"parent\"}')",
                rusqlite::params![format!("finish-{n:02}"), 690_000.0 + n as f64, 700_000.0 - n as f64 * 10.0],
            ).unwrap();
        }
        drop(conn);
        let state = test_app_state(format!("http://{addr}"), temp.path());
        let projected = fetch_subagent_projection_snapshot(&state, "parent", 700_100.0, false, &mut HashMap::new()).await.unwrap();
        let ids = projected.iter().map(|row| row.session_id.as_str()).collect::<Vec<_>>();
        // Finish order desc: finish-00(700000) .. finish-09(699910).
        assert_eq!(ids, ["finish-00", "finish-01", "finish-02", "finish-03", "finish-04", "finish-05", "finish-06", "finish-07", "finish-08", "finish-09"]);
        assert_eq!(projected.len(), 10);
    }

    #[tokio::test]
    async fn child_projection_messages_use_a_limited_latest_tail() {
        async fn api_messages(Query(query): Query<HashMap<String, String>>) -> Json<Value> {
            assert_eq!(query.get("order").map(String::as_str), Some("latest"));
            assert_eq!(query.get("limit").map(String::as_str), Some("200"));
            Json(serde_json::json!({"data": [{"id": 1, "timestamp": 1.0}]}))
        }

        let app = Router::new().route("/api/sessions/{id}/messages", get(api_messages));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let temp = tempfile::tempdir().unwrap();
        let state = test_app_state(format!("http://{addr}"), temp.path());

        let messages = fetch_session_messages_tail(&state, "child", SUBAGENT_CHILD_MESSAGE_LIMIT).await.unwrap();

        assert_eq!(messages.len(), 1);
    }

    #[tokio::test]
    async fn subagent_api_json_rejects_a_response_over_the_byte_limit() {
        async fn oversized() -> String {
            "x".repeat(256)
        }

        let app = Router::new().route("/oversized", get(oversized));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let temp = tempfile::tempdir().unwrap();
        let state = test_app_state(format!("http://{addr}"), temp.path());

        let error = fetch_api_json(&state, format!("http://{addr}/oversized"), 32).await.unwrap_err();

        assert!(error.to_string().contains("byte limit"));
    }

    #[tokio::test]
    async fn subagent_api_pagination_continues_and_deduplicates_session_ids() {
        async fn api_sessions(
            State(requested_offsets): State<Arc<std::sync::Mutex<Vec<usize>>>>,
            Query(query): Query<HashMap<String, String>>,
        ) -> Json<Value> {
            let offset = query.get("offset").and_then(|value| value.parse::<usize>().ok()).unwrap_or(0);
            assert!(!query.contains_key("source"));
            assert_eq!(query.get("include_children").map(String::as_str), Some("true"));
            requested_offsets.lock().unwrap().push(offset);
            if offset == 0 {
                let data = (0..2).map(|index| serde_json::json!({
                    "id": format!("other-{index}"),
                    "parent_session_id": "another",
                    "started_at": 499_000.0 - index as f64,
                    "last_active": 499_500.0 - index as f64
                })).collect::<Vec<_>>();
                return Json(serde_json::json!({"sessions": data, "has_more": true}));
            }
            Json(serde_json::json!({
                "sessions": [
                    {"id": "other-0", "parent_session_id": "another", "started_at": 499_000.0, "last_active": 499_500.0},
                    {"id": "target", "parent_session_id": "parent", "started_at": 498_000.0, "last_active": 498_100.0}
                ],
                "has_more": false
            }))
        }

        let requested_offsets = Arc::new(std::sync::Mutex::new(Vec::new()));
        let app = Router::new().route("/api/sessions", get(api_sessions)).with_state(requested_offsets.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let temp = tempfile::tempdir().unwrap();
        let state = test_app_state(format!("http://{addr}"), temp.path());

        let sessions = fetch_subagent_sessions(&state, 500_000.0).await.unwrap();
        let ids = sessions.iter().filter_map(|session| string_field(session, "id")).collect::<HashSet<_>>();

        assert_eq!(sessions.len(), 3);
        assert!(ids.contains("target"));
        assert_eq!(ids.len(), sessions.len());
        assert_eq!(*requested_offsets.lock().unwrap(), vec![0, 2]);
    }

    #[tokio::test]
    async fn subagent_api_pagination_rejects_an_empty_nonfinal_page() {
        async fn api_sessions() -> Json<Value> {
            Json(serde_json::json!({"data": [], "has_more": true}))
        }

        let app = Router::new().route("/api/sessions", get(api_sessions));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let temp = tempfile::tempdir().unwrap();
        let state = test_app_state(format!("http://{addr}"), temp.path());

        let error = fetch_subagent_sessions(&state, 500_000.0).await.unwrap_err();

        assert!(error.to_string().contains("pagination made no progress"));
    }

    #[tokio::test]
    async fn subagent_api_pagination_fails_closed_at_the_memory_limit() {
        async fn api_sessions(Query(query): Query<HashMap<String, String>>) -> Json<Value> {
            let offset = query.get("offset").and_then(|value| value.parse::<usize>().ok()).unwrap_or(0);
            let data = (offset..offset + SUBAGENT_PAGE_SIZE).map(|index| serde_json::json!({
                "id": format!("child-{index}"),
                "parent_session_id": "another",
                "started_at": 499_000.0,
                "last_active": 499_500.0
            })).collect::<Vec<_>>();
            Json(serde_json::json!({"data": data, "has_more": true}))
        }

        let app = Router::new().route("/api/sessions", get(api_sessions));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let temp = tempfile::tempdir().unwrap();
        let state = test_app_state(format!("http://{addr}"), temp.path());

        let error = fetch_subagent_sessions(&state, 500_000.0).await.unwrap_err();

        assert!(error.to_string().contains("in-memory safety limit"));
    }

    #[test]
    fn omitted_parent_is_preserved_and_marked_explicitly() {
        let session = serde_json::json!({
            "id": "nested",
            "parent_session_id": "omitted-parent",
            "started_at": 100.0,
            "ended_at": 101.0
        });
        let messages = vec![serde_json::json!({"role": "user", "content": "Review"})];
        let projection = project_subagent_session(Path::new("/nonexistent"), &session, &messages).unwrap();

        let marked = mark_subagent_omitted_ancestry(projection, &HashSet::new(), "parent");

        assert_eq!(marked.parent_session_id, "omitted-parent");
        assert!(marked.ancestry_omitted);
    }

    #[test]
    fn subagent_websocket_rejects_cross_origin_browser_handshakes() {
        let mut same_origin = HeaderMap::new();
        same_origin.insert(header::HOST, HeaderValue::from_static("yahu.example:443"));
        same_origin.insert(header::ORIGIN, HeaderValue::from_static("https://yahu.example:443"));
        assert!(subagent_websocket_origin_allowed(&same_origin));

        let mut cross_origin = same_origin.clone();
        cross_origin.insert(header::ORIGIN, HeaderValue::from_static("https://attacker.example"));
        assert!(!subagent_websocket_origin_allowed(&cross_origin));

        let mut native_client = HeaderMap::new();
        native_client.insert(header::HOST, HeaderValue::from_static("127.0.0.1:9642"));
        assert!(subagent_websocket_origin_allowed(&native_client));
    }

    #[test]
    fn subagent_feed_registry_reuses_one_broadcast_channel_per_session() {
        let mut feeds = HashMap::new();
        let (first, first_created) = subagent_feed_sender(&mut feeds, "parent");
        let (second, second_created) = subagent_feed_sender(&mut feeds, "parent");

        assert!(first_created);
        assert!(!second_created);
        assert!(first.same_channel(&second));
        assert_eq!(feeds.len(), 1);
    }

    #[test]
    fn completed_subagent_batches_use_the_idle_poll_interval() {
        fn projection(status: &str) -> SubagentProjection {
            SubagentProjection {
                session_id: "child".to_string(),
                parent_session_id: "parent".to_string(),
                ancestry_omitted: false,
                task: "Review".to_string(),
                context: None,
                model: None,
                status: status.to_string(),
                started_at: Some(1.0),
                ended_at: (status != "running").then_some(2.0),
                message_count: 1,
                tool_count: 0,
                api_calls: 0,
                current_tool: None,
                todos: Vec::new(),
                activity: Vec::new(),
                summary: None,
            }
        }

        assert_eq!(subagent_poll_delay(&[], None, 0), SUBAGENT_POLL_INTERVAL);
        assert_eq!(
            subagent_poll_delay(&[], None, SUBAGENT_EMPTY_FAST_POLLS),
            SUBAGENT_IDLE_POLL_INTERVAL
        );
        assert_eq!(
            subagent_poll_delay(&[projection("running")], None, SUBAGENT_EMPTY_FAST_POLLS),
            SUBAGENT_POLL_INTERVAL
        );
        assert_eq!(
            subagent_poll_delay(&[projection("completed")], None, 0),
            SUBAGENT_IDLE_POLL_INTERVAL
        );
        let active_goal = PersistentGoalProjection {
            text: "Goal".to_string(),
            status: "active".to_string(),
            created_at: 100.0,
            last_turn_at: 150.0,
            turns_used: 1,
            max_turns: 20,
            subgoals: Vec::new(),
            todos: Vec::new(),
            milestones: Vec::new(),
            last_reason: None,
            paused_reason: None,
            source_session_id: "parent".to_string(),
        };
        assert_eq!(
            subagent_poll_delay(&[projection("completed")], Some(&active_goal), SUBAGENT_EMPTY_FAST_POLLS),
            SUBAGENT_POLL_INTERVAL
        );
    }

    #[test]
    fn subagent_message_details_are_exposed_through_an_authenticated_lazy_route() {
        let backend_source = include_str!("../mod.rs");
        assert!(backend_source.contains("\"/chat/subagents/{session_id}/messages\""));
        assert!(backend_source.contains("\"/chat/subagents/{session_id}/snapshot\""));
    }

    #[test]
    fn subagent_projection_excludes_non_subagent_sessions_in_the_same_lineage() {
        let sessions = vec![
            serde_json::json!({
                "id": "telegram-continuation",
                "parent_session_id": "parent",
                "source": "telegram",
                "started_at": 900.0,
                "ended_at": null,
            }),
            serde_json::json!({
                "id": "real-subagent",
                "parent_session_id": "parent",
                "source": "subagent",
                "started_at": 901.0,
                "ended_at": null,
            }),
        ];

        let visible = select_visible_subagent_sessions("parent", &sessions, 1_000.0);

        assert_eq!(
            visible
                .iter()
                .filter_map(|session| string_field(session, "id"))
                .collect::<Vec<_>>(),
            vec!["real-subagent"],
        );
    }

    #[test]
    fn subagent_projection_excludes_session_switch_continuations_marked_as_delegates() {
        // Regression: a delegated child that inherits the parent source becomes the
        // conversation continuation after the parent ends with session_switch.
        // Goal-preview delegate markers must not render it as a subagent row.
        let sessions = vec![
            serde_json::json!({
                "id": "root",
                "parent_session_id": null,
                "source": "telegram",
                "end_reason": "session_switch",
                "started_at": 100.0,
                "ended_at": 150.0,
            }),
            serde_json::json!({
                "id": "delegate-continuation",
                "parent_session_id": "root",
                "source": "telegram",
                "end_reason": "session_switch",
                "started_at": 900.0,
                "ended_at": null,
                "_yahu_api_discovered_subagent": true,
            }),
            serde_json::json!({
                "id": "real-subagent",
                "parent_session_id": "delegate-continuation",
                "source": "subagent",
                "started_at": 901.0,
                "ended_at": null,
            }),
        ];

        let visible = select_visible_subagent_sessions("root", &sessions, 1_000.0);

        assert_eq!(
            visible
                .iter()
                .filter_map(|session| string_field(session, "id"))
                .collect::<Vec<_>>(),
            vec!["real-subagent"],
        );
    }

    #[test]
    fn subagent_projection_follows_a_subagent_through_a_non_subagent_continuation() {
        let sessions = vec![
            serde_json::json!({
                "id": "telegram-continuation",
                "parent_session_id": "parent",
                "source": "telegram",
                "started_at": 900.0,
                "ended_at": null,
            }),
            serde_json::json!({
                "id": "nested-subagent",
                "parent_session_id": "telegram-continuation",
                "source": "subagent",
                "started_at": 901.0,
                "ended_at": null,
            }),
        ];

        let visible = select_visible_subagent_sessions("parent", &sessions, 1_000.0);

        assert_eq!(
            visible
                .iter()
                .filter_map(|session| string_field(session, "id"))
                .collect::<Vec<_>>(),
            vec!["nested-subagent"],
        );
    }

    #[test]
    fn subagent_websocket_uses_api_unauthorized_response_path() {
        let auth_source = include_str!("../auth.rs");
        assert!(auth_source.contains("path.starts_with(\"/chat/subagents\")"));
    }

    #[test]
    fn persistent_goal_prefers_the_newest_family_incarnation() {
        let temp = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE state_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                parent_session_id TEXT,
                started_at REAL,
                ended_at REAL,
                end_reason TEXT,
                source TEXT,
                session_key TEXT,
                chat_id TEXT,
                thread_id TEXT
             );",
        ).unwrap();
        conn.execute("INSERT INTO sessions VALUES ('root',NULL,1,2,'session_switch','telegram','same-key','chat','topic')", []).unwrap();
        conn.execute("INSERT INTO sessions VALUES ('tip','root',10,NULL,NULL,'telegram','same-key','chat','topic')", []).unwrap();
        conn.execute("INSERT INTO sessions VALUES ('other',NULL,11,NULL,NULL,'telegram','other-key','chat','other')", []).unwrap();
        for (key, goal, status, created) in [
            ("goal:root", "stale paused plan", "paused", 100.0),
            ("goal:tip", "current running plan", "active", 900.0),
            ("goal:other", "unrelated chat plan", "active", 999.0),
        ] {
            conn.execute(
                "INSERT INTO state_meta (key, value) VALUES (?1, ?2)",
                rusqlite::params![
                    key,
                    serde_json::json!({"goal": goal, "status": status, "created_at": created}).to_string()
                ],
            )
            .unwrap();
        }
        drop(conn);

        let goal = load_persistent_goal(temp.path(), "root").unwrap().unwrap();
        assert_eq!(goal.text, "current running plan");
        assert_eq!(goal.status, "active");
        assert_eq!(goal.created_at, 900.0);
        assert_eq!(goal.source_session_id, "tip");

        // Keep the newest finished goal, never the older paused incarnation.
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute(
            "UPDATE state_meta SET value = ?1 WHERE key = 'goal:tip'",
            rusqlite::params![
                serde_json::json!({"goal": "current running plan", "status": "done", "created_at": 900.0}).to_string()
            ],
        )
        .unwrap();
        drop(conn);
        let completed = load_persistent_goal(temp.path(), "root").unwrap().unwrap();
        assert_eq!(completed.status, "done");
        assert_eq!(completed.text, "current running plan");
        assert_eq!(completed.source_session_id, "tip");
        let conn = rusqlite::Connection::open(temp.path().join("state.db")).unwrap();
        conn.execute(
            "UPDATE state_meta SET value = ?1 WHERE key = 'goal:tip'",
            [serde_json::json!({"goal": "current running plan", "status": "cleared", "created_at": 900.0}).to_string()],
        ).unwrap();
        drop(conn);
        assert!(load_persistent_goal(temp.path(), "root").unwrap().is_none());
    }
