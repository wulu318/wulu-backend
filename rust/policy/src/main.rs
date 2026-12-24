#![forbid(unsafe_code)]
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use tiny_http::{Header, Method, Response, Server};

// Both policy and plan are read in one snapshot, including during admin edits.
fn describe(db: &Connection) -> rusqlite::Result<Value> {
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
    describe(&db)?;
    let server = Server::http(("127.0.0.1", port))?;
    println!("http://{}", server.server_addr());
    for req in server.incoming_requests() {
        let (status, data) = if req.url() != "/api/plans/policy" {
            (404, json!({"code":404}))
        } else if req.method() != &Method::Get {
            (405, json!({"code":405}))
        } else {
            match describe(&db) {
                Ok(v) => (200, v),
                Err(_) => (503, json!({"code":503})),
            }
        };
        let _ = req.respond(
            Response::from_string(data.to_string())
                .with_status_code(status)
                .with_header(
                    Header::from_bytes("Content-Type", "application/json; charset=utf-8").unwrap(),
                )
                .with_header(Header::from_bytes("Cache-Control", "no-store").unwrap()),
        );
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
        assert!(describe(&db).is_err());
        db.execute_batch("CREATE TABLE token_plan_policy(singleton,mode,revision,plan_id); INSERT INTO token_plan_policy VALUES(1,'other',1,NULL);").unwrap();
        assert!(describe(&db).is_err());
    }
}
