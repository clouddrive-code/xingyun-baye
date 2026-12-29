import rules from '../backend/rules.json' with { type: 'json' };
import { Arena, GameError, ACTIVE, now, randomHex, utcDay } from './engine.mjs';
import { Storage, sha256, equalSecret, passwordDigest, sessionMaterial, normalizeHandle } from './storage.mjs';

const COOKIE = "nebula_session";
const baseHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", "Content-Language": "zh-CN" };
const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), { status, headers: { ...baseHeaders, "Content-Type": "application/json; charset=utf-8", ...extra } });
const fail = (error) => json({ error: error instanceof GameError ? error.message : "服务暂时无法完成请求，请稍后重试。", ...error.details ?? {} }, error.status ?? 500);
function sessionCookie(token = "", secure = true, clear = false) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Max-Age=${clear ? 0 : 7 * 86400}${secure ? "; Secure; SameSite=None; Partitioned" : "; SameSite=Lax"}`;
}
async function readJSON(request, limit = 12e4) {
  if ((request.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase() !== "application/json") throw new GameError("请求需使用 application/json 格式。", 415);
  if (Number(request.headers.get("Content-Length")) > limit) throw new GameError("请求内容过大。", 413);
  if (!request.body) throw new GameError("请求内容不能为空。");
  const reader = request.body.getReader(), chunks = [];
  let length = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel();
      throw new GameError("请求内容过大。", 413);
    }
    chunks.push(value);
  }
  try {
    const all = new Uint8Array(length);
    let i = 0;
    for (const chunk of chunks) {
      all.set(chunk, i);
      i += chunk.byteLength;
    }
    const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(all));
    if (!body || Array.isArray(body) || typeof body !== "object") throw Error();
    return body;
  } catch {
    throw new GameError("请求内容必须是有效的 JSON 对象。");
  }
}
export class ArenaState {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.store = new Storage(ctx.storage);
    this.rates = new Map();
    this.streams = new Set();
    this.timer = null;
    this.timerDelay = 0;
    this.alarmUntil = 0;
    ctx.blockConcurrencyWhile(async () => {
      this.store.initialize();
      this.arena = new Arena(this.store, rules, { wake: () => this.wake() });
    });
  }
  rate(key, limit, seconds) {
    const time = now(), q = (this.rates.get(key) ?? []).filter((t) => time - t < seconds);
    if (q.length >= limit) throw new GameError("操作过于频繁，请稍等片刻再试。", 429);
    if (this.rates.size >= 2e4 && !this.rates.has(key)) throw new GameError("当前请求较多，请稍后再试。", 429);
    q.push(time);
    this.rates.set(key, q);
  }
  maintainTimer() {
    const matches = [...this.arena.matches.values()], active = matches.some((m) => ACTIVE.has(m.phase));
    const delay = matches.some((m) => ["countdown", "playing"].includes(m.phase)) ? 50 : active ? 1e3 : this.streams.size ? 100 : 0;
    if (delay === this.timerDelay) return;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.timerDelay = delay;
    if (delay) this.timer = setInterval(() => {
      try {
        this.arena.advance();
        this.broadcast();
        this.maintainTimer();
      } catch (error) {
        console.error("竞技场计时器异常。", error.name);
      }
    }, delay);
  }
  wake() {
    this.maintainTimer();
    if (this.alarmUntil < Date.now() + 3e4) {
      this.alarmUntil = Date.now() + 6e4;
      this.ctx.waitUntil(this.ctx.storage.setAlarm(this.alarmUntil).catch(() => console.error("竞技场恢复闹钟设置失败。")));
    }
  }
  async alarm() {
    this.arena.advance();
    this.broadcast();
    this.store.cleanup();
    for (const [key, q] of this.rates) if (!q.length || now() - q[q.length - 1] > 3600) this.rates.delete(key);
    this.alarmUntil = 0;
    if ([...this.arena.matches.values()].some((m) => ACTIVE.has(m.phase))) this.wake();
    else this.maintainTimer();
  }
  closeStream(s) {
    if (s.closed) return;
    s.closed = true;
    this.streams.delete(s);
    try {
      s.controller.close();
    } catch {
    }
    s.removeAbort?.();
  }
  broadcast() {
    for (const s of [...this.streams]) this.sendStream(s);
  }
  sendStream(s, force = false) {
    if (s.closed) return;
    const time = now(), gap = s.match.phase === "playing" ? 0.1 : 0.35;
    if (!force && time - s.lastSent < gap - 5e-3) return;
    if (time - s.lastAuth > 5) {
      const current = this.store.session(s.hash);
      s.lastAuth = time;
      if (!current || current.id !== s.uid) {
        try {
          s.controller.enqueue(new TextEncoder().encode("event: expired\ndata: {}\n\n"));
        } catch {
        }
        this.closeStream(s);
        return;
      }
    }
    if (s.controller.desiredSize !== null && s.controller.desiredSize <= 0) {
      if (time - s.lastSent > 12) this.closeStream(s);
      return;
    }
    try {
      const state = s.match.snapshot(s.uid);
      s.controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(state) + "\n\n"));
      s.lastSent = time;
      s.match.seen.set(s.uid, this.arena.clock());
      if (!ACTIVE.has(state.phase)) this.closeStream(s);
    } catch {
      this.closeStream(s);
    }
  }
  stream(request, match, user) {
    if ([...this.streams].filter((s) => s.uid === user.id).length >= 3) throw new GameError("这个账号已有三个实时连接，请先关闭其他标签页。", 429);
    let subscription;
    const stream = new ReadableStream({
      start: (controller) => {
        subscription = { controller, uid: user.id, hash: user.token_hash, match, lastSent: 0, lastAuth: now(), closed: false };
        this.streams.add(subscription);
        controller.enqueue(new TextEncoder().encode("retry: 1200\n\n"));
      },
      pull: () => {
        if (subscription && subscription.lastSent === 0) this.sendStream(subscription, true);
      },
      cancel: () => {
        if (subscription) this.closeStream(subscription);
        this.maintainTimer();
      }
    }, { highWaterMark: 2 });
    const abort = () => this.closeStream(subscription);
    request.signal.addEventListener("abort", abort, { once: true });
    subscription.removeAbort = () => request.signal.removeEventListener("abort", abort);
    this.sendStream(subscription, true);
    this.wake();
    return new Response(stream, { headers: { ...baseHeaders, "Content-Type": "text/event-stream; charset=utf-8", "X-Accel-Buffering": "no" } });
  }
  async currentUser(request) {
    const token = (request.headers.get("Cookie") ?? "").split(";").map((s) => s.trim()).find((s) => s.startsWith(COOKIE + "="))?.slice(COOKIE.length + 1);
    if (!token || token.length > 200) return null;
    return this.store.session(await sha256(token));
  }
  requireUser(user, request, csrf = false) {
    if (!user) throw new GameError("请先登录指挥官账号。", 401);
    if (csrf && !equalSecret(request.headers.get("X-CSRF-Token") ?? "", user.csrf)) throw new GameError("登录会话已改变，请刷新页面后再试。", 403);
    return user;
  }
  sameOrigin(request) {
    const allowed = request.headers.get("X-Arena-Origin"), origin = request.headers.get("Origin");
    if (!allowed) throw new GameError("请通过 Pages 站点访问竞技场。", 403);
    if (origin) {
      let actual;
      try {
        actual = new URL(origin);
      } catch {
        throw new GameError("无效的请求来源。", 403);
      }
      if (!["http:", "https:"].includes(actual.protocol) || actual.origin !== allowed) throw new GameError("不允许跨站修改游戏数据。", 403);
    } else if (request.headers.get("Sec-Fetch-Site") === "cross-site") throw new GameError("不允许跨站修改游戏数据。", 403);
  }
  async authenticate(request, register, ip) {
    this.rate("auth-ip:" + ip, 40, 300);
    const data = await readJSON(request, 2e3), { handle, key } = normalizeHandle(data.handle), password = data.password;
    this.rate("auth-handle:" + key, 10, 300);
    if (typeof password !== "string" || [...password].length > 128 || [...password].length < (register ? 10 : 1)) throw new GameError("密码长度需为 10–128 个字符。");
    let uid, session;
    if (register) {
      this.rate("register:" + ip, 20, 3600);
      const salt = randomHex(16), digest = await passwordDigest(password, salt);
      uid = randomHex(16);
      session = await sessionMaterial(uid);
      this.store.register({ id: uid, handle, key, salt, digest, session });
    } else {
      const row = this.store.one("SELECT * FROM users WHERE handle_key=?", key);
      const digest = await passwordDigest(password, row?.salt ?? "7a".repeat(16), row?.password_iterations ?? 1e5);
      if (!row || !equalSecret(digest, row.password_hash)) throw new GameError("账号名或密码不正确。", 401);
      uid = row.id;
      session = await sessionMaterial(uid);
      this.store.transaction(() => this.store.storeSession(session));
    }
    const user = this.store.session(session.tokenHash);
    return json({ me: this.store.userPayload(user, this.arena), csrf: session.csrf }, register ? 201 : 200, { "Set-Cookie": sessionCookie(session.token, request.headers.get("X-Arena-Secure") === "1") });
  }
  async fetch(request) {
    try {
      return await this.dispatch(request);
    } catch (error) {
      if (!(error instanceof GameError)) console.error("竞技场请求失败。", error.name);
      return fail(error);
    }
  }
  async dispatch(request) {
    const path = new URL(request.url).pathname, ip = request.headers.get("X-Arena-Client-IP") ?? "local";
    if (!request.headers.get("X-Arena-Origin")) throw new GameError("请通过 Pages 站点访问竞技场。", 403);
    if (!["GET", "POST"].includes(request.method)) throw new GameError("此接口不支持这个请求方式。", 405);
    this.arena.advance();
    if (request.method === "GET") {
      this.rate("read:" + ip, 600, 60);
      const user2 = await this.currentUser(request);
      if (path === "/api/health") return json({ ok: true, version: "6.0", locale: "zh-CN", runtime: "Cloudflare Durable Objects", environment: this.env.STAGE ?? "production" });
      if (path === "/api/session") return json({ me: this.store.userPayload(user2, this.arena), version: "6.0", locale: "zh-CN", utcDate: utcDay() });
      if (path === "/api/hub") return json(this.store.hub(user2, this.arena, { platform: "cloudflare", preview: request.headers.get("X-Arena-Preview") === "1", environment: this.env.STAGE ?? "production" }));
      const benchmark = /^\/api\/benchmarks\/([a-f0-9]{32})$/.exec(path);
      if (benchmark) {
        const row = this.store.one("SELECT s.user_id,u.handle,s.day,s.score,s.duration FROM scores s JOIN users u ON u.id=s.user_id WHERE s.user_id=? AND s.day=? ORDER BY s.score DESC,s.duration ASC,s.created ASC LIMIT 1", benchmark[1], utcDay());
        if (!row) throw new GameError("这位指挥官今天还没有服务器验证的竞速通关成绩。", 404);
        return json(row);
      }
      if (path === "/api/vault") {
        this.requireUser(user2, request);
        return json(this.store.vault(user2.id));
      }
      const found2 = /^\/api\/matches\/([a-f0-9]{24})(\/events)?$/.exec(path);
      if (found2) {
        this.requireUser(user2, request);
        const match = this.arena.get(found2[1], user2.id);
        return found2[2] ? this.stream(request, match, user2) : json(match.snapshot(user2.id));
      }
      throw new GameError("未找到这个接口。", 404);
    }
    this.sameOrigin(request);
    if (["/api/auth/register", "/api/auth/login"].includes(path)) return this.authenticate(request, path.endsWith("register"), ip);
    const user = this.requireUser(await this.currentUser(request), request, true), uid = user.id, body = await readJSON(request);
    if (path === "/api/auth/logout") {
      this.store.run("DELETE FROM sessions WHERE token_hash=?", user.token_hash);
      for (const s of [...this.streams]) if (s.hash === user.token_hash) this.closeStream(s);
      return json({ ok: true }, 200, { "Set-Cookie": sessionCookie("", request.headers.get("X-Arena-Secure") === "1", true) });
    }
    if (path === "/api/vault") {
      this.rate("vault:" + uid, 10, 60);
      return json(this.store.saveVault(uid, body));
    }
    if (["/api/matches/signal", "/api/rooms/create", "/api/rooms/quick", "/api/rooms/join"].includes(path)) {
      this.rate("entry:" + uid, 12, 60);
      let match;
      if (path === "/api/matches/signal") match = await this.arena.create(user, "signal");
      else if (path === "/api/rooms/create") match = await this.arena.create(user, "duel", body.public === true);
      else if (path === "/api/rooms/quick") match = await this.arena.quick(user);
      else {
        if (typeof body.code !== "string" || body.code.length > 20) throw new GameError("请输入八位房间邀请码。");
        match = this.arena.join(user, body.code);
      }
      return json(match.snapshot(uid), 201);
    }
    const found = /^\/api\/matches\/([a-f0-9]{24})\/(ready|command|resign|map)$/.exec(path);
    if (found) {
      this.rate("orders:" + uid, 36, 1);
      const match = this.arena.get(found[1], uid), action = found[2];
      if (action === "map") {
        match.selectMap(uid, body.mapId);
      } else if (action === "ready") {
        if (match.phase !== "waiting") throw new GameError("这场行动已经开始。", 409);
        if (typeof body.hero !== "string" || !Object.hasOwn(this.arena.heroes, body.hero) || typeof body.ready !== "boolean") throw new GameError("请选择指挥官并设置准备状态。");
        if ((body.mapRevision !== void 0 || match.mapRevision > 0) && body.mapRevision !== match.mapRevision) throw new GameError("房主已更换战场，请确认新地图后重新准备。", 409);
        const player = match.players[match.role(uid)];
        player.hero = body.hero;
        player.ready = body.ready;
        if (Object.keys(match.players).length === 2 && Object.values(match.players).every((p) => p.ready)) match.begin();
      } else if (action === "resign") match.resign(uid);
      else {
        match.command(uid, body);
        return json({ ok: true, serverTime: Math.round(match.elapsed * 1e3) / 1e3 });
      }
      this.broadcast();
      return json(match.snapshot(uid));
    }
    throw new GameError("未找到这个接口。服务器不接受客户端上传战绩分数。", 404);
  }
}

export default {
  async fetch(request, env) {
    try {
      return await env.ARENA.getByName("xingyun-shared-arena-v4").fetch(request);
    } catch {
      return json({ error: "竞技场暂时不可用，请稍后重试。" }, 503);
    }
  }
};
