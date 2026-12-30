#![forbid(unsafe_code)]
use rusqlite::{types::ValueRef, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use tiny_http::{Header, Method, Response, Server};

const MAX_MODELS: usize = 256;
const MAX_CATALOG_BYTES: usize = 256 * 1024;
const FORBIDDEN_KEYS: &[&str] = &[
    "apikey",
    "key",
    "token",
    "secret",
    "password",
    "baseurl",
    "url",
    "endpoint",
    "authorization",
    "credential",
    "credentials",
    "privatekey",
    "accesskey",
    "cookie",
    "clientsecret",
    "appsecret",
    "refreshtoken",
    "accesstoken",
    "signingsecret",
    "sessionkey",
    "passphrase",
];
const MEDIA_FIELDS: &[&str] = &[
    "modelid",
    "id",
    "name",
    "modelname",
    "description",
    "provider",
    "providerlabel",
    "apiformat",
    "supportsimage",
    "supportsthinking",
    "contextwindow",
    "costmultiplier",
    "credits",
    "price",
    "unit",
    "duration",
    "resolution",
    "enabled",
    "displayorder",
];

fn safe_label(value: Option<&Value>, max: usize) -> String {
    let Some(text) = value.and_then(Value::as_str) else {
        return String::new();
    };
    let mut output = String::with_capacity(text.len().min(max * 4));
    for character in text.chars().take(max) {
        let code = character as u32;
        let prohibited = code <= 0x1f
            || code == 0x7f
            || (0x202a..=0x202e).contains(&code)
            || (0x2066..=0x2069).contains(&code);
        output.push(if prohibited { ' ' } else { character });
    }
    output.trim().to_owned()
}

fn normalized_key(key: &str) -> String {
    key.chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn contains_forbidden(value: &Value, depth: usize) -> bool {
    if depth > 16 {
        return true;
    }
    match value {
        Value::Array(items) => {
            items.len() > MAX_MODELS || items.iter().any(|item| contains_forbidden(item, depth + 1))
        }
        Value::Object(map) => map.iter().any(|(key, item)| {
            FORBIDDEN_KEYS.contains(&normalized_key(key).as_str())
                || contains_forbidden(item, depth + 1)
        }),
        _ => false,
    }
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(value)) => !value.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

fn to_text_model(raw: &Value) -> Option<Value> {
    let map = raw.as_object()?;
    let model_id = map
        .get("modelId")
        .or_else(|| map.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if model_id.is_empty()
        || model_id.len() > 128
        || !model_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_./:-".contains(&byte))
    {
        return None;
    }
    let raw_provider = map
        .get("provider")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let reserved_placeholder = raw_provider.eq_ignore_ascii_case("unverified");
    let provider_key: String = if reserved_placeholder {
        String::new()
    } else {
        raw_provider
            .chars()
            .map(|character| character.to_ascii_lowercase())
            .filter(|character| {
                character.is_ascii_lowercase()
                    || character.is_ascii_digit()
                    || matches!(character, '_' | '.' | '-')
            })
            .take(40)
            .collect()
    };
    let explicit_label = safe_label(map.get("providerLabel"), 80);
    let youdao_alias = model_id.to_ascii_lowercase().ends_with("-youdaoinner");
    let known_youdao = matches!(
        provider_key.as_str(),
        "youdaozhiyun" | "youdaoinner" | "youdao-inner" | "youdao_inner"
    );
    let canonical_youdao = youdao_alias || known_youdao;
    let provider = if canonical_youdao {
        "youdaozhiyun"
    } else if provider_key.is_empty() {
        "unverified"
    } else {
        provider_key.as_str()
    };
    let attributed = canonical_youdao
        || !provider_key.is_empty()
        || (!explicit_label.is_empty() && explicit_label != "未标注来源");
    let provider_source = if youdao_alias {
        "server-alias"
    } else if attributed {
        "catalog"
    } else {
        "unverified"
    };
    let provider_label = if canonical_youdao {
        "网易有道 · Youdao".to_owned()
    } else if !explicit_label.is_empty() && explicit_label != "未标注来源" {
        explicit_label
    } else if !provider_key.is_empty() {
        safe_label(map.get("provider"), 80)
    } else {
        "未标注来源".to_owned()
    };
    let api_format = {
        let value = safe_label(map.get("apiFormat"), 32);
        if value.is_empty() {
            "openai".to_owned()
        } else {
            value
        }
    };
    if !api_format.bytes().all(|byte| {
        byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-')
    }) {
        return None;
    }
    let model_name = {
        let primary = safe_label(map.get("modelName"), 80);
        if primary.is_empty() {
            let fallback = safe_label(map.get("name"), 80);
            if fallback.is_empty() {
                model_id.to_owned()
            } else {
                fallback
            }
        } else {
            primary
        }
    };
    let mut model = serde_json::Map::new();
    model.insert("modelId".into(), json!(model_id));
    model.insert("modelName".into(), json!(model_name));
    model.insert("provider".into(), json!(provider));
    model.insert("providerLabel".into(), json!(provider_label));
    model.insert("providerSource".into(), json!(provider_source));
    model.insert("apiFormat".into(), json!(api_format));
    model.insert(
        "supportsImage".into(),
        json!(truthy(map.get("supportsImage"))),
    );
    model.insert(
        "supportsThinking".into(),
        json!(truthy(map.get("supportsThinking"))),
    );
    model.insert(
        "explicitContextCache".into(),
        json!(truthy(map.get("explicitContextCache"))),
    );
    if let Some(context) = map
        .get("contextWindow")
        .and_then(Value::as_f64)
        .filter(|value| *value > 0.0)
    {
        model.insert("contextWindow".into(), json!(context));
    }
    if let Some(cost) = map
        .get("costMultiplier")
        .and_then(Value::as_f64)
        .filter(|value| *value > 0.0)
    {
        model.insert("costMultiplier".into(), json!(cost));
    }
    let description = safe_label(map.get("description"), 500);
    if !description.is_empty() {
        model.insert("description".into(), json!(description));
    }
    Some(Value::Object(model))
}

fn normalize_media(value: Option<&Value>) -> Option<Value> {
    let Some(value) = value else {
        return Some(json!([]));
    };
    let items = value.as_array()?;
    if items.len() > MAX_MODELS {
        return None;
    }
    let mut output = Vec::with_capacity(items.len());
    for item in items {
        let map = item.as_object()?;
        let mut normalized = serde_json::Map::new();
        for (key, field) in map {
            let normalized_name = normalized_key(key);
            if FORBIDDEN_KEYS.contains(&normalized_name.as_str())
                || !MEDIA_FIELDS.contains(&normalized_name.as_str())
            {
                return None;
            }
            let safe = match field {
                Value::String(text) if text.chars().count() <= 500 => {
                    json!(safe_label(Some(field), 500))
                }
                Value::Number(number) if number.as_f64().is_some_and(f64::is_finite) => {
                    field.clone()
                }
                Value::Bool(_) | Value::Null => field.clone(),
                _ => return None,
            };
            normalized.insert(key.clone(), safe);
        }
        output.push(Value::Object(normalized));
    }
    Some(Value::Array(output))
}

fn normalize_catalog(input: &Value) -> Option<Value> {
    if contains_forbidden(input, 0) {
        return None;
    }
    let map = input.as_object()?;
    if map
        .keys()
        .any(|key| !matches!(key.as_str(), "textModels" | "imageModels" | "videoModels"))
    {
        return None;
    }
    let text = map.get("textModels")?.as_array()?;
    if text.len() > MAX_MODELS {
        return None;
    }
    let images = normalize_media(map.get("imageModels"))?;
    let videos = normalize_media(map.get("videoModels"))?;
    let mut ids = std::collections::HashSet::with_capacity(text.len());
    let mut text_models = Vec::with_capacity(text.len());
    for raw in text {
        let model = to_text_model(raw)?;
        let id = model.get("modelId")?.as_str()?;
        if !ids.insert(id.to_owned()) {
            return None;
        }
        text_models.push(model);
    }
    let catalog = json!({
        "textModels": text_models,
        "imageModels": images,
        "videoModels": videos
    });
    if serde_json::to_string(&catalog).ok()?.len() > MAX_CATALOG_BYTES {
        return None;
    }
    Some(catalog)
}

fn fallback_catalog(db: &Connection) -> rusqlite::Result<Value> {
    let mut statement = db.prepare("SELECT model_access FROM plans WHERE is_active = 1")?;
    let rows = statement.query_map([], |row| row.get::<_, Option<String>>(0))?;
    let mut ids = Vec::new();
    for row in rows {
        let Some(raw) = row? else {
            continue;
        };
        let Ok(Value::Array(access)) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        for id in access {
            let Some(id) = id.as_str() else {
                continue;
            };
            if !id.is_empty() && id != "*" && !ids.iter().any(|known: &String| known == id) {
                ids.push(id.to_owned());
            }
        }
    }
    let models: Vec<Value> = ids
        .into_iter()
        .filter_map(|id| to_text_model(&json!({"modelId": id})))
        .collect();
    Ok(json!({"textModels": models, "imageModels": [], "videoModels": []}))
}

fn describe_catalog(db: &Connection) -> rusqlite::Result<Value> {
    let tx = db.unchecked_transaction()?;
    let value = tx
        .query_row(
            "SELECT value FROM system_config WHERE key = 'MODEL_CATALOG'",
            [],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten();
    let configured = value
        .as_deref()
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .and_then(|value| normalize_catalog(&value))
        .filter(|catalog| {
            catalog
                .get("textModels")
                .and_then(Value::as_array)
                .is_some_and(|models| !models.is_empty())
        });
    let degraded = configured.is_none() && value.is_some();
    let (catalog, source) = match configured {
        Some(catalog) => (catalog, "configured"),
        None => (fallback_catalog(&tx)?, "fallback"),
    };
    tx.commit()?;
    Ok(json!({
        "code": 0,
        "data": catalog,
        "catalogSource": source,
        "degraded": degraded
    }))
}

// Both policy and plan are read in one snapshot, including during admin edits.
fn describe_policy(db: &Connection) -> rusqlite::Result<Value> {
    let tx = db.unchecked_transaction()?;
    let (mode, revision, id) = tx.query_row(
        "SELECT mode,revision,plan_id FROM token_plan_policy WHERE singleton=1",
        [],
        |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        },
    )?;
    let read = |r: &rusqlite::Row<'_>| {
        Ok(json!({
        "id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,
        "quotaMonthly":r.get::<_,i64>(2)?,"maxContextTokens":r.get::<_,i64>(3)?
        }))
    };
    let plan=match mode.as_str(){
 "personal"=>None,
 "fixed"=>tx.query_row("SELECT id,name,quota_monthly,max_context_tokens FROM plans WHERE is_active=1 AND id=?",[id],read).optional()?,
 "highest"=>tx.query_row("SELECT id,name,quota_monthly,max_context_tokens FROM plans WHERE is_active=1 ORDER BY sort_order DESC,quota_monthly DESC,id LIMIT 1",[],read).optional()?,
 _=>return Err(rusqlite::Error::InvalidQuery)
 };
    tx.commit()?;
    Ok(
        json!({"code":0,"data":{"mode":mode,"revision":revision,"paymentConfigured":false,"unavailable":mode!="personal" && plan.is_none(),"plan":plan}}),
    )
}

fn sql_json_value(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(value) => json!(value),
        ValueRef::Real(value) if value.is_finite() => json!(value),
        ValueRef::Real(_) => Value::Null,
        ValueRef::Text(bytes) => json!(String::from_utf8_lossy(bytes)),
        ValueRef::Blob(bytes) => json!({"type": "Buffer", "data": bytes}),
    }
}

fn plan_json_column(value: ValueRef<'_>, default: &'static str) -> rusqlite::Result<Value> {
    // Express applies `p.features || '{}'` / `p.model_access || '[]'` before
    // JSON.parse. Match the JavaScript truthiness cases used by SQLite values.
    let raw = match value {
        ValueRef::Null => default.to_owned(),
        ValueRef::Integer(0) => default.to_owned(),
        ValueRef::Real(0.0) => default.to_owned(),
        ValueRef::Integer(value) => value.to_string(),
        ValueRef::Real(value) => value.to_string(),
        ValueRef::Text(bytes) | ValueRef::Blob(bytes) => {
            let text = String::from_utf8_lossy(bytes);
            if text.is_empty() {
                default.to_owned()
            } else {
                text.into_owned()
            }
        }
    };
    serde_json::from_str(&raw).map_err(|_| rusqlite::Error::InvalidQuery)
}

fn describe_plans(db: &Connection) -> rusqlite::Result<Value> {
    let mut statement =
        db.prepare("SELECT * FROM plans WHERE is_active = 1 ORDER BY sort_order")?;
    let names: Vec<String> = statement.column_names().map(str::to_owned).collect();
    let features_index = names.iter().position(|name| name == "features");
    let model_access_index = names.iter().position(|name| name == "model_access");
    let rows = statement.query_map([], |row| {
        let mut plan = serde_json::Map::new();
        let mut model_access = json!([]);
        for (index, name) in names.iter().enumerate() {
            if Some(index) == features_index {
                plan.insert(name.clone(), plan_json_column(row.get_ref(index)?, "{}")?);
            } else if Some(index) == model_access_index {
                plan.insert(name.clone(), sql_json_value(row.get_ref(index)?));
                model_access = plan_json_column(row.get_ref(index)?, "[]")?;
            } else {
                plan.insert(name.clone(), sql_json_value(row.get_ref(index)?));
            }
        }
        if features_index.is_none() {
            plan.insert("features".into(), json!({}));
        }
        plan.insert("modelAccess".into(), model_access);
        Ok(Value::Object(plan))
    })?;
    let mut plans = Vec::new();
    for row in rows {
        plans.push(row?);
    }
    Ok(json!({"code": 0, "data": plans}))
}

fn serve() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut args = std::env::args_os().skip(1);
    let db = Connection::open_with_flags(
        args.next().ok_or("database")?,
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    db.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=300;")?;
    let port = args
        .next()
        .unwrap_or_else(|| "8191".into())
        .to_str()
        .ok_or("port")?
        .parse::<u16>()?;
    if args.next().is_some() {
        return Err("arguments".into());
    }
    describe_policy(&db)?;
    describe_catalog(&db)?;
    let server = Server::http(("127.0.0.1", port))?;
    println!("http://{}", server.server_addr());
    for req in server.incoming_requests() {
        let route = req.url();
        let known = matches!(
            route,
            "/api/plans" | "/api/plans/policy" | "/api/models/pricing-catalog"
        );
        let (status, data) = if !known {
            (404, json!({"code":404}))
        } else if req.method() != &Method::Get {
            (405, json!({"code":405}))
        } else {
            let result = match route {
                "/api/plans" => describe_plans(&db),
                "/api/plans/policy" => describe_policy(&db),
                _ => describe_catalog(&db),
            };
            match result {
                Ok(value) => (200, value),
                Err(_) => (503, json!({"code":503})),
            }
        };
        let mut response = Response::from_string(data.to_string())
            .with_status_code(status)
            .with_header(
                Header::from_bytes("Content-Type", "application/json; charset=utf-8").unwrap(),
            );
        if route != "/api/plans" {
            response =
                response.with_header(Header::from_bytes("Cache-Control", "no-store").unwrap());
        }
        let _ = req.respond(response);
    }
    Ok(())
}
fn main() {
    if serve().is_err() {
        eprintln!("Policy unavailable. Check database, schema and loopback port.");
        std::process::exit(2)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn incomplete_schema_is_never_a_grant() {
        let db = Connection::open_in_memory().unwrap();
        assert!(describe_policy(&db).is_err());
        assert!(describe_catalog(&db).is_err());
        db.execute_batch("CREATE TABLE token_plan_policy(singleton,mode,revision,plan_id); INSERT INTO token_plan_policy VALUES(1,'other',1,NULL);").unwrap();
        assert!(describe_policy(&db).is_err());
    }

    #[test]
    fn public_plans_preserve_types_defaults_and_sort_order() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE plans(
                id TEXT PRIMARY KEY,name TEXT NOT NULL,description TEXT,
                price_monthly REAL,price_yearly REAL,quota_monthly INTEGER,
                features TEXT,model_access TEXT,max_context_tokens INTEGER,
                is_active INTEGER,sort_order INTEGER,created_at INTEGER,
                future_flag INTEGER DEFAULT 7
            );
            INSERT INTO plans(id,name,description,price_monthly,price_yearly,quota_monthly,features,model_access,max_context_tokens,is_active,sort_order,created_at)
              VALUES('later','Later',NULL,29.5,295,2000000,'{\"a\":1}','[\"m2\"]',16384,1,2,12);
            INSERT INTO plans(id,name,description,price_monthly,price_yearly,quota_monthly,features,model_access,max_context_tokens,is_active,sort_order,created_at)
              VALUES('first','First','',0,0,100000,NULL,'',4096,1,0,10);
            INSERT INTO plans(id,name,description,price_monthly,price_yearly,quota_monthly,features,model_access,max_context_tokens,is_active,sort_order,created_at)
              VALUES('hidden','Hidden','x',0,0,0,'{}','[]',4096,0,-1,9);",
        )
        .unwrap();
        let value = describe_plans(&db).unwrap();
        assert_eq!(value["code"], 0);
        assert_eq!(value["data"][0]["id"], "first");
        assert_eq!(value["data"][0]["features"], json!({}));
        assert_eq!(value["data"][0]["modelAccess"], json!([]));
        assert_eq!(value["data"][0]["future_flag"], 7);
        assert_eq!(value["data"][1]["id"], "later");
        assert_eq!(value["data"][1]["price_monthly"], json!(29.5));
        assert_eq!(value["data"][1]["features"], json!({"a": 1}));
        assert_eq!(value["data"][1]["modelAccess"], json!(["m2"]));
        assert_eq!(value["data"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn malformed_plan_json_is_unavailable_for_express_fallback() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE plans(
                id TEXT PRIMARY KEY,name TEXT NOT NULL,description TEXT,
                price_monthly REAL,price_yearly REAL,quota_monthly INTEGER,
                features TEXT,model_access TEXT,max_context_tokens INTEGER,
                is_active INTEGER,sort_order INTEGER,created_at INTEGER
            );
            INSERT INTO plans VALUES('bad','Bad','',0,0,0,'{broken','[]',4096,1,0,0);",
        )
        .unwrap();
        assert!(describe_plans(&db).is_err());
    }

    #[test]
    fn catalog_attributes_youdao_and_never_accepts_secret_fields() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE system_config(key,value); CREATE TABLE plans(model_access,is_active);",
        )
        .unwrap();
        let catalog = json!({"textModels":[{
            "modelId":"glm-YoudaoInner","modelName":"GLM",
            "provider":"wulu-server","providerLabel":"WULU 官方",
            "supportsImage":true
        }]});
        db.execute(
            "INSERT INTO system_config VALUES ('MODEL_CATALOG',?)",
            [catalog.to_string()],
        )
        .unwrap();
        let value = describe_catalog(&db).unwrap();
        assert_eq!(value["catalogSource"], "configured");
        assert_eq!(value["data"]["textModels"][0]["provider"], "youdaozhiyun");
        assert_eq!(
            value["data"]["textModels"][0]["providerLabel"],
            "网易有道 · Youdao"
        );
        assert_eq!(
            value["data"]["textModels"][0]["providerSource"],
            "server-alias"
        );
        let unsafe_catalog = json!({"textModels":[{
            "modelId":"safe","apiKey":"sk-secret"
        }]});
        db.execute(
            "UPDATE system_config SET value=? WHERE key='MODEL_CATALOG'",
            [unsafe_catalog.to_string()],
        )
        .unwrap();
        let value = describe_catalog(&db).unwrap();
        assert_eq!(value["catalogSource"], "fallback");
        assert_eq!(value["degraded"], true);
        assert!(value["data"]["textModels"].as_array().unwrap().is_empty());
    }

    #[test]
    fn catalog_fallback_deduplicates_plan_access_and_ignores_wildcard() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE system_config(key,value); CREATE TABLE plans(model_access,is_active); INSERT INTO plans VALUES ('[\"a\",\"*\",\"b\"]',1),('[\"b\",\"c\"]',1),('[\"ignored\"]',0);").unwrap();
        let value = describe_catalog(&db).unwrap();
        let ids: Vec<_> = value["data"]["textModels"]
            .as_array()
            .unwrap()
            .iter()
            .map(|model| model["modelId"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["a", "b", "c"]);
        assert_eq!(value["catalogSource"], "fallback");
        assert_eq!(value["degraded"], false);
    }
}
