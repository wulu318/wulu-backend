'use strict';
const {randomBytes,createHash} = require('node:crypto');
const digest = token => createHash('sha256').update(token).digest('hex');
const now = () => Math.floor(Date.now()/1000);
function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS native_sessions (
    digest TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires INTEGER NOT NULL
  ); CREATE INDEX IF NOT EXISTS native_expiry ON native_sessions(expires);
  CREATE TRIGGER IF NOT EXISTS revoke_native_on_change AFTER UPDATE OF password_hash,is_active ON users
    WHEN NEW.password_hash IS NOT OLD.password_hash OR NEW.is_active=0
    BEGIN DELETE FROM native_sessions WHERE user_id=NEW.id; END;`);
}
function issue(db,userId) {
  const token = 'wn1_'+randomBytes(32).toString('hex');
  db.prepare('DELETE FROM native_sessions WHERE expires<=?').run(now());
  db.prepare('INSERT INTO native_sessions VALUES (?,?,?)').run(digest(token),userId,now()+7*86400);
  return token;
}
function authenticate(db,req,token) {
  if (!/^wn1_[0-9a-f]{64}$/.test(token)) return null;
  const route = req.method+' '+req.baseUrl+req.path;
  if (!['GET /api/models/available','POST /api/v1/chat/completions','POST /api/auth/logout'].includes(route)) return null;
  const key = digest(token);
  const row = db.prepare(`SELECT user_id FROM native_sessions s JOIN users u ON s.user_id=u.id
    WHERE s.digest=? AND s.expires>? AND u.is_active=1`).get(key,now());
  return row && {sub:row.user_id, nativeDigest:key};
}
function revoke(db,key) {
  return db.prepare('DELETE FROM native_sessions WHERE digest=?').run(key).changes===1;
}
module.exports={init,issue,authenticate,revoke};
