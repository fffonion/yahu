// WorkBuddy (Tencent CodeBuddy) credit quota.
//
// Verified against the desktop client's billing endpoint:
// - POST {base}/v2/billing/meter/get-user-resource with an empty JSON body
//   returns data.Response.Data.Accounts[], one row per purchased credit pack
//   (PackageName, CapacitySizePrecise/CapacityUsedPrecise in credits, and a
//   CycleEndTime in China Standard Time).
// - GET on the same path is a 404; the enterprise route
//   (/v2/billing/meter/get-enterprise-resource) rejects personal tokens.
// - Accounts live in ~/.hermes/auth.json credential_pool.workbuddy with a ~30
//   day OAuth access token. Yahu only reads that pool: it never refreshes or
//   rewrites Hermes auth state, so an expired token is reported, not renewed.

const WORKBUDDY_BILLING_PATH: &str = "/v2/billing/meter/get-user-resource";
const WORKBUDDY_LEDGER_PATH: &str = "/billing/meter/get-user-request-usage";
const WORKBUDDY_LEDGER_PAGE_SIZE: u64 = 100;
const WORKBUDDY_LEDGER_LIMIT: u64 = 3000;
const WORKBUDDY_API_BASE: &str = "https://copilot.tencent.com";
const WORKBUDDY_DEFAULT_DOMAIN: &str = "www.codebuddy.cn";
const WORKBUDDY_ORIGIN: &str = "https://www.codebuddy.cn";

struct WorkbuddyAccount {
    label: String,
    access_token: String,
    uid: String,
    domain: String,
    expires_at_ms: Option<i64>,
}

fn workbuddy_accounts(hermes_home: &Path) -> Vec<WorkbuddyAccount> {
    let path = hermes_home.join("auth.json");
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(entries) = value
        .get("credential_pool")
        .and_then(|pool| pool.get("workbuddy"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let mut accounts: Vec<WorkbuddyAccount> = Vec::new();
    for (index, entry) in entries.iter().enumerate() {
        let access_token = entry
            .get("access_token")
            .or_else(|| entry.get("api_key"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default()
            .to_string();
        if access_token.is_empty() {
            continue;
        }
        let label = ["nickname", "label"]
            .iter()
            .find_map(|key| {
                entry
                    .get(*key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| format!("账号{}", index + 1));
        let mut unique = label.clone();
        let mut suffix = 2;
        while accounts.iter().any(|account| account.label == unique) {
            unique = format!("{label} ({suffix})");
            suffix += 1;
        }
        let domain = entry
            .get("domain")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .unwrap_or(WORKBUDDY_DEFAULT_DOMAIN)
            .to_string();
        let uid = json_string_or_number(entry.get("uid")).unwrap_or_default();
        if accounts.iter().any(|account| account.access_token == access_token
            || (!uid.is_empty() && account.uid == uid && account.domain == domain)) {
            continue;
        }
        accounts.push(WorkbuddyAccount {
            label: unique,
            access_token,
            uid,
            domain,
            expires_at_ms: entry.get("expires_at_ms").and_then(provider_number).map(|value| value as i64),
        });
    }
    accounts.sort_by_key(|account| account.label.to_lowercase());
    accounts
}

fn workbuddy_safe_error(err: &str) -> String {
    let head: Vec<&str> = err.split_whitespace().take(2).collect();
    if head.first().is_some_and(|first| *first == "HTTP") {
        return head.join(" ");
    }
    "请求失败".into()
}

fn workbuddy_credit_text(value: f64) -> String {
    let mut text = format!("{:.2}", value.max(0.0));
    while text.contains('.') && text.ends_with('0') {
        text.pop();
    }
    if text.ends_with('.') {
        text.pop();
    }
    text
}

fn workbuddy_package_label(name: &str) -> String {
    let trimmed = name.trim();
    let shortened = trimmed.strip_prefix("CodeBuddy").unwrap_or(trimmed).trim();
    if shortened.is_empty() {
        trimmed.to_string()
    } else {
        shortened.to_string()
    }
}

/// `CycleEndTime` is a bare "YYYY-MM-DD HH:MM:SS" China Standard Time stamp.
fn workbuddy_cycle_end(text: &str) -> Option<i64> {
    let naive = chrono::NaiveDateTime::parse_from_str(text.trim(), "%Y-%m-%d %H:%M:%S").ok()?;
    let offset = chrono::FixedOffset::east_opt(8 * 3600)?;
    naive.and_local_timezone(offset).single().map(|stamp| stamp.timestamp())
}

struct WorkbuddyPack {
    window: ProviderUsageWindow,
    available: f64,
    exhausted: bool,
    started_at: Option<i64>,
}

fn workbuddy_packs(
    payload: &Value,
    account_prefix: Option<&str>,
    now: i64,
) -> Result<Vec<WorkbuddyPack>, String> {
    let accounts = payload
        .get("data")
        .and_then(|data| data.get("Response"))
        .and_then(|response| response.get("Data"))
        .and_then(|data| data.get("Accounts"))
        .and_then(Value::as_array)
        .ok_or_else(|| "返回内容缺少额度包".to_string())?;
    let mut windows = Vec::new();
    for pack in accounts {
        if pack.get("CapacityUnit").and_then(Value::as_str)
            .is_some_and(|unit| !matches!(unit, "credit" | "credits")) {
            continue;
        }
        let package = pack
            .get("PackageName")
            .and_then(Value::as_str)
            .map(workbuddy_package_label)
            .filter(|label| !label.is_empty())
            .unwrap_or_else(|| "额度包".to_string());
        let size = pack
            .get("CapacitySizePrecise")
            .and_then(provider_number)
            .or_else(|| pack.get("CycleCapacitySizePrecise").and_then(provider_number))
            .or_else(|| pack.get("CapacitySize").and_then(provider_number));
        let used = pack
            .get("ActualCycleCapacityUsed")
            .and_then(provider_number)
            .or_else(|| pack.get("CapacityUsedPrecise").and_then(provider_number))
            .or_else(|| pack.get("CapacityUsed").and_then(provider_number));
        let (Some(size), Some(used)) = (size, used) else {
            return Err(format!("{package} 缺少有效额度"));
        };
        // Empty packs carry no signal on the card.
        if size <= 0.0 {
            continue;
        }
        let timestamp = |key| pack.get(key).and_then(Value::as_str).and_then(workbuddy_cycle_end);
        let remaining = ["CycleCapacityRemainPrecise", "CapacityRemainPrecise", "CycleCapacityRemain", "CapacityRemain"]
            .into_iter().find_map(|key| pack.get(key).and_then(provider_number))
            .unwrap_or(size - used).max(0.0);
        let reset_at = timestamp("CycleEndTime");
        let started_at = timestamp("CycleStartTime").or_else(|| timestamp("CreateTime"));
        let deduction_time = |key| pack.get(key).and_then(provider_number)
            .filter(|value| *value > 0.0).map(|value| if value >= 100_000_000_000.0 { (value / 1000.0) as i64 } else { value as i64 });
        let active = pack.get("Status").and_then(provider_number) != Some(3.0)
            && started_at.is_none_or(|start| start <= now)
            && deduction_time("DeductionStartTime").is_none_or(|start| start <= now)
            && [reset_at, timestamp("ExpiredTime"), deduction_time("DeductionEndTime")]
                .into_iter().flatten().all(|end| now <= end);
        let exhausted = used >= size || (active && remaining == 0.0);
        let available = if active && !exhausted { remaining } else { 0.0 };
        windows.push(WorkbuddyPack {
            window: ProviderUsageWindow {
                window: match account_prefix {
                    Some(prefix) => format!("{prefix} · {package}"),
                    None => package,
                },
                used: Some(format!("{} / {}", workbuddy_credit_text((size - available).max(0.0)), workbuddy_credit_text(size))),
                reset: reset_at.map(provider_reset_text_local),
                reset_at,
            },
            available,
            exhausted,
            started_at,
        });
    }
    if windows.is_empty() {
        return Err("当前账号没有可用额度包".to_string());
    }
    Ok(windows)
}

async fn workbuddy_request(
    state: &AppState,
    base: &str,
    account: &WorkbuddyAccount,
    path: &str,
    body: Value,
) -> Result<Value, String> {
    let mut headers = vec![
        ("Accept".to_string(), "application/json".to_string()),
        ("Content-Type".to_string(), "application/json".to_string()),
        ("Authorization".to_string(), format!("Bearer {}", account.access_token)),
        ("X-No-Enterprise-Id".to_string(), "1".to_string()),
        ("X-Domain".to_string(), account.domain.clone()),
        ("X-CodeBuddy-Request".to_string(), "1".to_string()),
        ("X-Requested-With".to_string(), "XMLHttpRequest".to_string()),
        ("Origin".to_string(), WORKBUDDY_ORIGIN.to_string()),
        ("Referer".to_string(), format!("{WORKBUDDY_ORIGIN}/")),
        ("Accept-Language".to_string(), "zh-CN".to_string()),
    ];
    if !account.uid.is_empty() {
        headers.push(("X-User-Id".to_string(), account.uid.clone()));
    }
    let url = format!("{}{path}", base.trim_end_matches('/'));
    let payload = provider_http_post_json(&state.client, &url, body, &headers).await?;
    match payload.get("code").and_then(provider_number) {
        Some(0.0) => Ok(payload),
        _ => Err("上游返回无效状态".into()),
    }
}

// This endpoint returns request bodies as well as billing fields. Retain only
// request IDs for pagination and the sum of Credits; never persist its rows.
async fn workbuddy_today_credits(
    state: &AppState,
    base: &str,
    account: &WorkbuddyAccount,
    day_start: i64,
) -> Result<f64, String> {
    let date = chrono::DateTime::from_timestamp(day_start + 8 * 3600, 0)
        .ok_or("计费日期无效")?.format("%Y-%m-%d").to_string();
    let mut ids = std::collections::HashSet::new();
    let mut total = 0;
    let mut credits = 0.0;
    for page in 1..=WORKBUDDY_LEDGER_LIMIT / WORKBUDDY_LEDGER_PAGE_SIZE {
        let payload = workbuddy_request(state, base, account, WORKBUDDY_LEDGER_PATH, serde_json::json!({
            "startTime": format!("{date} 00:00:00"),
            "endTime": format!("{date} 23:59:59"),
            "pageNum": page,
            "pageSize": WORKBUDDY_LEDGER_PAGE_SIZE,
        })).await?;
        let data = payload.get("data").ok_or("返回内容缺少计费记录")?;
        let count = json_string_or_number(data.get("total")).and_then(|value| value.parse::<u64>().ok()).ok_or("返回内容缺少计费总数")?;
        total = total.max(count);
        if total >= WORKBUDDY_LEDGER_LIMIT {
            return Err("计费记录达到分页上限".into());
        }
        let rows = data.get("data").and_then(Value::as_array).ok_or("返回内容缺少计费记录")?;
        let previous_len = ids.len();
        for row in rows {
            let id = json_string_or_number(row.get("requestId")).ok_or("计费记录缺少请求标识")?;
            let at = row.get("requestTime").and_then(Value::as_str).and_then(workbuddy_cycle_end)
                .or_else(|| row.get("requestTime").and_then(codex_timestamp)).ok_or("计费记录时间无效")?;
            let credit = row.get("credit").and_then(provider_number).filter(|value| *value >= 0.0)
                .ok_or("计费记录积分无效")?;
            if ids.insert(id) && (day_start..day_start+86400).contains(&at) {
                credits += credit;
            }
        }
        if ids.len() as u64 == total && credits.is_finite() {
            return Ok(credits);
        }
        if ids.len() <= previous_len || ids.len() as u64 > total {
            break;
        }
    }
    Err("计费记录分页不完整".into())
}

async fn fetch_workbuddy_usage_at(state: &AppState, base: &str, now: i64) -> ProviderUsageSection {
    let mut section = ProviderUsageSection {
        provider: "workbuddy".into(),
        title: "WorkBuddy 用量".into(),
        ..Default::default()
    };
    let accounts = workbuddy_accounts(&state.hermes_home);
    if accounts.is_empty() {
        section
            .errors
            .push("缺少 auth.json credential_pool.workbuddy；用 Hermes 的 WorkBuddy 登录流程生成".into());
        return section;
    }
    let multi_account = accounts.len() > 1;
    let now_ms = now * 1000;
    let day_start = provider_daily_day_start(now);
    let mut packs = Vec::new();
    let mut today = 0.0;
    let mut complete = true;
    let mut have_balance = false;
    for account in accounts {
        let scoped = |message: String| {
            if multi_account {
                format!("{}：{message}", account.label)
            } else {
                message
            }
        };
        if account.expires_at_ms.is_some_and(|expires| expires > 0 && expires < now_ms) {
            section
                .errors
                .push(scoped("凭据已过期，请在 Hermes 侧重新登录 workbuddy".into()));
            complete = false;
            continue;
        }
        let (quota, ledger) = tokio::join!(
            workbuddy_request(state, base, &account, WORKBUDDY_BILLING_PATH, serde_json::json!({})),
            tokio::time::timeout(PROVIDER_USAGE_TIMEOUT, workbuddy_today_credits(state, base, &account, day_start)),
        );
        let existing_errors = section.errors.len();
        match quota {
            Ok(payload) => {
                match workbuddy_packs(&payload, multi_account.then_some(account.label.as_str()), now) {
                    Ok(account_packs) => {
                        packs.extend(account_packs);
                        have_balance = true;
                    }
                    Err(err) => section.errors.push(scoped(err)),
                }
            }
            Err(err) => {
                let safe = workbuddy_safe_error(&err);
                let message = if safe == "HTTP 401" || safe == "HTTP 403" {
                    "授权已失效，请在 Hermes 侧重新登录 workbuddy".to_string()
                } else {
                    format!("额度查询失败：{safe}")
                };
                section.errors.push(scoped(message));
            }
        }
        match ledger {
            Ok(Ok(credits)) => today += credits,
            _ => {
                complete = false;
                if section.errors.len() == existing_errors {
                    section.errors.push(scoped("今日积分用量查询失败".into()));
                }
            }
        }
    }
    if have_balance {
        section.available_credits = Some(packs.iter().map(|pack| pack.available).sum());
    }
    let (mut active, mut exhausted): (Vec<_>, Vec<_>) = packs.into_iter()
        .filter(|pack| pack.available > 0.0 || pack.exhausted).partition(|pack| !pack.exhausted);
    active.sort_by_key(|pack| pack.window.reset_at.unwrap_or(i64::MAX));
    exhausted.sort_by_key(|pack| std::cmp::Reverse((pack.started_at, pack.window.reset_at)));
    section.windows = active.into_iter().chain(exhausted.into_iter().take(2)).map(|pack| pack.window).collect();
    if complete && today.is_finite() {
        section.windows.push(ProviderUsageWindow {
            window: "今日积分用量".into(),
            used: Some(format!("{today} Credit")),
            reset: None,
            reset_at: None,
        });
    }
    section
}

async fn fetch_workbuddy_usage(state: &AppState) -> ProviderUsageSection {
    let _guard = state.provider_usage_cache.workbuddy_refresh.lock().await;
    fetch_workbuddy_usage_at(state, WORKBUDDY_API_BASE, chrono::Utc::now().timestamp()).await
}
