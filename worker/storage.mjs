import { GameError, now, hex, randomHex, publicUser, utcDay } from './engine.mjs';

export const encoder = new TextEncoder();
export async function sha256(value) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}
export function equalSecret(a, b) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
export const PASSWORD_ITERATIONS = 1e5;
export async function passwordDigest(password, salt, iterations = PASSWORD_ITERATIONS) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bytes = Uint8Array.from(salt.match(/../g), (pair) => parseInt(pair, 16));
  return hex(new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", salt: bytes, iterations, hash: "SHA-256" }, key, 256)));
}
export async function sessionMaterial(uid) {
  const token = randomHex(32);
  return { token, tokenHash: await sha256(token), uid, csrf: randomHex(24), created: now(), expires: now() + 7 * 86400 };
}
export function normalizeHandle(value) {
  if (typeof value !== "string") throw new GameError("请输入中文或英文账号名。");
  const handle = value.normalize("NFKC").trim();
  if (!/^[\p{Script=Han}A-Za-z][\p{Script=Han}A-Za-z0-9_]{1,19}$/u.test(handle)) throw new GameError("账号名需为 2–20 个汉字、英文字母、数字或下划线，且以汉字或字母开头。");
  return { handle, key: handle.toLowerCase() };
}
export class Storage {
  constructor(state) {
    this.state = state;
    this.sql = state.sql;
  }
  run(query, ...args) {
    return this.sql.exec(query, ...args);
  }
  rows(query, ...args) {
    return this.run(query, ...args).toArray();
  }
  one(query, ...args) {
    return this.rows(query, ...args)[0] ?? null;
  }
  scalar(query, ...args) {
    const row = this.one(query, ...args);
    return row ? Object.values(row)[0] : 0;
  }
  transaction(fn) {
    return this.state.transactionSync(fn);
  }
  initialize() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,handle TEXT NOT NULL,handle_key TEXT NOT NULL UNIQUE,
        salt TEXT NOT NULL,password_hash TEXT NOT NULL,password_iterations INTEGER NOT NULL DEFAULT 100000,
        created REAL NOT NULL,last_seen REAL NOT NULL,rating INTEGER NOT NULL DEFAULT 1000,
        wins INTEGER NOT NULL DEFAULT 0,losses INTEGER NOT NULL DEFAULT 0,draws INTEGER NOT NULL DEFAULT 0,duels INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        csrf TEXT NOT NULL,created REAL NOT NULL,expires REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
      CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires);
      CREATE INDEX IF NOT EXISTS users_seen ON users(last_seen);
      CREATE TABLE IF NOT EXISTS matches (
        id TEXT PRIMARY KEY,code TEXT NOT NULL UNIQUE,mode TEXT NOT NULL,day TEXT NOT NULL,seed INTEGER NOT NULL,
        status TEXT NOT NULL,public INTEGER NOT NULL DEFAULT 0,host_id TEXT REFERENCES users(id),guest_id TEXT REFERENCES users(id),
        host_hero TEXT NOT NULL DEFAULT 'nova',guest_hero TEXT NOT NULL DEFAULT 'nova',created REAL NOT NULL,
        finished REAL,duration REAL NOT NULL DEFAULT 0,winner TEXT REFERENCES users(id),reason TEXT,rated INTEGER NOT NULL DEFAULT 0,result_json TEXT
      );
      CREATE INDEX IF NOT EXISTS matches_day ON matches(day,mode,status);
      CREATE INDEX IF NOT EXISTS matches_host ON matches(host_id,created);
      CREATE INDEX IF NOT EXISTS matches_guest ON matches(guest_id,created);
      CREATE TABLE IF NOT EXISTS scores (
        id INTEGER PRIMARY KEY AUTOINCREMENT,match_id TEXT NOT NULL UNIQUE REFERENCES matches(id),
        user_id TEXT NOT NULL REFERENCES users(id),day TEXT NOT NULL,score INTEGER NOT NULL,duration REAL NOT NULL,
        captures INTEGER NOT NULL,created REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS scores_day ON scores(day,score DESC);
      CREATE INDEX IF NOT EXISTS scores_user_day ON scores(user_id,day,score DESC);
      CREATE TABLE IF NOT EXISTS medals (
        user_id TEXT NOT NULL REFERENCES users(id),medal TEXT NOT NULL,earned REAL NOT NULL,PRIMARY KEY(user_id,medal)
      );
      CREATE TABLE IF NOT EXISTS vaults (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,revision INTEGER NOT NULL,
        profile_json TEXT NOT NULL,updated REAL NOT NULL
      );
    `);
    this.run("UPDATE matches SET status='interrupted',finished=?,reason=? WHERE status IN ('waiting','countdown','playing')", now(), "竞技场服务已重启，本局取消，段位积分未改变。");
    this.cleanup();
  }
  cleanup() {
    this.run("DELETE FROM sessions WHERE expires<?", now());
  }
  storeSession(s) {
    this.run("INSERT INTO sessions VALUES(?,?,?,?,?)", s.tokenHash, s.uid, s.csrf, s.created, s.expires);
    this.run("DELETE FROM sessions WHERE user_id=? AND token_hash NOT IN (SELECT token_hash FROM sessions WHERE user_id=? ORDER BY created DESC LIMIT 6)", s.uid, s.uid);
  }
  register({ id, handle, key, salt, digest, session }) {
    return this.transaction(() => {
      if (this.one("SELECT id FROM users WHERE handle_key=?", key)) throw new GameError("这个账号名已被注册，请换一个名字或直接登录。", 409);
      this.run("INSERT INTO users(id,handle,handle_key,salt,password_hash,password_iterations,created,last_seen) VALUES(?,?,?,?,?,?,?,?)", id, handle, key, salt, digest, PASSWORD_ITERATIONS, now(), now());
      this.storeSession(session);
    });
  }
  session(hash) {
    const row = this.one("SELECT u.*,s.csrf,s.token_hash,s.expires FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires>?", hash, now());
    if (row && row.last_seen < now() - 25) this.run("UPDATE users SET last_seen=? WHERE id=?", now(), row.id);
    return row;
  }
  userPayload(user, arena) {
    if (!user) return null;
    const uid = user.id, row = this.one("SELECT * FROM users WHERE id=?", uid);
    if (!row) return null;
    return { ...publicUser(row), dailyBest: this.scalar("SELECT COALESCE(MAX(score),0) FROM scores WHERE user_id=? AND day=?", uid, utcDay()), signalDays: this.scalar("SELECT COUNT(DISTINCT day) FROM scores WHERE user_id=?", uid), medals: this.rows("SELECT medal FROM medals WHERE user_id=?", uid).map((r) => r.medal), vault: this.one("SELECT revision,updated FROM vaults WHERE user_id=?", uid) ?? { revision: 0, updated: null }, activeMatchId: arena.active(uid)?.id ?? null, csrf: user.csrf ?? null };
  }
  awardMedals(uid) {
    const row = this.one("SELECT * FROM users WHERE id=?", uid), clears = this.scalar("SELECT COUNT(DISTINCT day) FROM scores WHERE user_id=?", uid);
    const conditions = { first_signal: clears >= 1, first_duel: row.wins >= 1, triple_ace: row.wins >= 3, signal_hunter: clears >= 3 }, fresh = [];
    for (const [medal, earned] of Object.entries(conditions)) if (earned && !this.one("SELECT medal FROM medals WHERE user_id=? AND medal=?", uid, medal)) {
      this.run("INSERT INTO medals VALUES(?,?,?)", uid, medal, now());
      fresh.push(medal);
    }
    return fresh;
  }
  settle(match, winner, reason, interrupted = false) {
    return this.transaction(() => {
      const outcome = { mode: match.mode, winnerRole: winner, reason, duration: Math.round(match.elapsed * 100) / 100, rated: false, ratingDelta: {}, ratings: {}, scores: {}, newMedals: {}, day: match.day };
      const existing = this.one("SELECT status,result_json FROM matches WHERE id=?", match.id);
      if (!existing) return outcome;
      if (["finished", "interrupted", "cancelled"].includes(existing.status)) return existing.result_json ? JSON.parse(existing.result_json) : outcome;
      if (match.mode === "duel" && !interrupted && match.players[2]) {
        const a = match.players[1].id, b = match.players[2].id, ua = this.one("SELECT * FROM users WHERE id=?", a), ub = this.one("SELECT * FROM users WHERE id=?", b);
        const paired = this.scalar("SELECT COUNT(*) FROM matches WHERE mode='duel' AND day=? AND rated=1 AND ((host_id=? AND guest_id=?) OR (host_id=? AND guest_id=?))", match.day, a, b, b, a);
        const rated = paired < 3, expected = 1 / (1 + 10 ** ((ub.rating - ua.rating) / 400)), actual = winner === 1 ? 1 : winner === 2 ? 0 : 0.5, delta = rated ? Math.round(32 * (actual - expected)) : 0;
        outcome.rated = rated;
        outcome.ratings = { [a]: Math.max(0, ua.rating + delta), [b]: Math.max(0, ub.rating - delta) };
        outcome.ratingDelta = { [a]: outcome.ratings[a] - ua.rating, [b]: outcome.ratings[b] - ub.rating };
        for (const [role, uid] of [[1, a], [2, b]]) this.run("UPDATE users SET rating=?,wins=wins+?,losses=losses+?,draws=draws+?,duels=duels+1 WHERE id=?", outcome.ratings[uid], winner === role ? 1 : 0, winner !== 0 && winner !== role ? 1 : 0, winner === 0 ? 1 : 0, uid);
        if (!rated) outcome.ratingNote = "友谊赛：同一对指挥官今天已有三场计分对决，本局不改变段位积分。";
      } else if (match.mode === "signal" && winner === 1 && !interrupted) {
        const uid = match.players[1].id, stats = match.stats[1], score = 1e3 + 100 * stats.captured.size + Math.max(0, Math.floor((180 - match.elapsed) * 10)) + (stats.losses === 0 ? 200 : 0);
        outcome.personalBest = score > this.scalar("SELECT COALESCE(MAX(score),0) FROM scores WHERE user_id=? AND day=?", uid, match.day);
        outcome.scores[uid] = score;
        this.run("INSERT INTO scores(match_id,user_id,day,score,duration,captures,created) VALUES(?,?,?,?,?,?,?)", match.id, uid, match.day, score, outcome.duration, stats.captured.size, now());
      }
      for (const p of Object.values(match.players)) if (p.id) outcome.newMedals[p.id] = this.awardMedals(p.id);
      this.run("UPDATE matches SET status=?,finished=?,duration=?,winner=?,reason=?,rated=?,result_json=? WHERE id=?", interrupted ? "interrupted" : "finished", now(), outcome.duration, match.players[winner]?.id ?? null, reason, outcome.rated ? 1 : 0, JSON.stringify(outcome), match.id);
      return outcome;
    });
  }
  vault(uid) {
    const row = this.one("SELECT revision,profile_json,updated FROM vaults WHERE user_id=?", uid);
    return row ? { revision: row.revision, updated: row.updated, profile: JSON.parse(row.profile_json) } : { revision: 0, updated: null, profile: null };
  }
  saveVault(uid, body) {
    if (!body.profile || Array.isArray(body.profile) || typeof body.profile !== "object" || body.profile.version !== 2) throw new GameError("只支持备份星云霸业的第 2 版战役存档格式。");
    const encoded = JSON.stringify(body.profile);
    if (encoder.encode(encoded).length > 1e5) throw new GameError("战役存档过大。", 413);
    return this.transaction(() => {
      const current = this.one("SELECT revision FROM vaults WHERE user_id=?", uid)?.revision ?? 0;
      if (!Number.isInteger(body.revision) || body.revision !== current) throw new GameError("云端已有更新的备份，请刷新并确认后再覆盖。", 409, { revision: current });
      this.run("INSERT INTO vaults VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET revision=excluded.revision,profile_json=excluded.profile_json,updated=excluded.updated", uid, current + 1, encoded, now());
      return { ok: true, revision: current + 1 };
    });
  }
  hub(user, arena, hosting) {
    const day = utcDay();
    const ladder = this.rows("SELECT id,handle,rating,wins,losses,draws,duels FROM users WHERE duels>0 ORDER BY rating DESC,wins DESC,duels ASC,handle LIMIT 50");
    const daily = this.rows(`WITH personal AS (
      SELECT s.user_id,s.score,s.duration,s.captures,s.created,u.handle,
      ROW_NUMBER() OVER (PARTITION BY s.user_id ORDER BY s.score DESC,s.duration ASC,s.created ASC) AS rn
      FROM scores s JOIN users u ON u.id=s.user_id WHERE s.day=?
    ) SELECT user_id,handle,score,duration,captures,created FROM personal WHERE rn=1 ORDER BY score DESC,duration ASC,created ASC LIMIT 50`, day);
    const recent = user ? this.rows(`SELECT m.id,m.mode,m.day,m.duration,m.reason,m.rated,m.result_json,a.handle AS host,b.handle AS guest,a.id AS host_id,b.id AS guest_id,m.host_hero,m.guest_hero FROM matches m JOIN users a ON a.id=m.host_id LEFT JOIN users b ON b.id=m.guest_id WHERE m.status='finished' AND (m.host_id=? OR m.guest_id=?) ORDER BY m.finished DESC LIMIT 10`, user.id, user.id).map(({ result_json, ...r }) => ({ ...r, outcome: JSON.parse(result_json || "{}") })) : [];
    const rooms = [...arena.matches.values()].filter((m) => m.mode === "duel" && m.public && m.phase === "waiting" && !m.players[2] && arena.clock() - m.created < 900 && arena.clock() - (m.seen.get(m.players[1].id) ?? 0) < 15).map((m) => ({ id: m.id, code: m.code, host: m.players[1].handle, hero: m.players[1].hero, rating: m.players[1].rating }));
    return { version: "6.0", locale: "zh-CN", utcDate: day, season: "开放赛季", hosting, players: this.scalar("SELECT COUNT(*) FROM users"), activePlayers: this.scalar("SELECT COUNT(*) FROM users WHERE last_seen>?", now() - 300), me: this.userPayload(user, arena), ladder, daily, rooms, recent, rules: { timeLimit: 180, disconnectGrace: 45, ratedPerPairPerDay: 3, commanderLevel: 1, dailyCommander: "nova", starterCards: ["resupply", "barrier"] } };
  }
}
