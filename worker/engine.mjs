export const STEP = 0.05;
export const LIMIT = 180;
export const ACTIVE = new Set(["waiting", "countdown", "playing"]);
export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export class GameError extends Error {
  constructor(message, status = 400, details = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}
export const utcDay = () => (new Date()).toISOString().slice(0, 10);
export const now = () => Date.now() / 1e3;
export const hex = (bytes) => Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
export const randomHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
export const publicUser = (row) => Object.fromEntries(["id", "handle", "rating", "wins", "losses", "draws", "duels"].map((k) => [k, row[k]]));
export const distance = (a, b) => Math.hypot(a.x - b.x, (a.y - b.y) * 0.72);
export const round = (n, digits = 2) => Math.round(n * 10 ** digits) / 10 ** digits;
export async function dailySeed(day) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("nebula-online-v1:" + day));
  return new DataView(bytes).getUint32(0, false);
}
export function seededRandom(seed) {
  let value = seed >>> 0;
  return () => {
    value += 1831565813;
    let t = value;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
export class Match {
  constructor(arena, id, code, mode, host, day, seed, isPublic = false) {
    Object.assign(this, { arena, id, code, mode, day, seed, public: isPublic, phase: "waiting", created: arena.clock(), startAt: 0, lastStep: 0, elapsed: 0 });
    this.players = { 1: { ...publicUser(host), hero: "nova", ready: false } };
    if (mode === "signal") this.players[2] = { id: null, handle: "余烬 AI", hero: "nova", ready: true, rating: 0, duels: 0, wins: 0, losses: 0, draws: 0 };
    this.seen = new Map([[host.id, this.created]]);
    this.random = seededRandom(seed);
    this.nodes = [];
    this.fleets = [];
    this.fleetSeq = 0;
    this.events = [];
    this.eventSeq = 0;
    this.outcome = null;
    this.stats = Object.fromEntries([1, 2].map((role) => [role, { charge: 60, cd: [0, 0, 0], boost: 0, overclock: 0, captured: new Set(), losses: 0, sent: 0 }]));
    this.aiTimer = 6;
    this.env = "calm";
    this.mapId = "confluence";
    this.mapRevision = 0;
  }
  role(uid) {
    return Number(Object.keys(this.players).find((r) => this.players[r].id === uid)) || null;
  }
  emit(kind, role, node = null, text = "") {
    this.events.push({ seq: ++this.eventSeq, kind, role, node, text });
    this.events = this.events.slice(-24);
  }
  selectMap(uid, id) {
    if (this.role(uid) !== 1) throw new GameError("只有房主可以选择战场。", 403);
    if (this.mode !== "duel" || this.phase !== "waiting") throw new GameError("只能在真人候战房更换地图。", 409);
    if (typeof id !== "string" || !Object.hasOwn(this.arena.rules.duelMaps, id)) throw new GameError("请选择有效的镜像地图。");
    if (id === this.mapId) return;
    this.mapId = id;
    this.mapRevision++;
    for (const p of Object.values(this.players)) p.ready = false;
    this.arena.wake();
  }
  begin() {
    if (this.phase !== "waiting") return;
    this.phase = "countdown";
    this.startAt = this.arena.clock() + 3;
    this.lastStep = this.startAt;
    let rows;
    if (this.mode === "signal") {
      const layouts = this.arena.rules.layouts;
      this.env = ["calm", "ion", "storm"][this.seed % 3];
      rows = layouts[this.seed % layouts.length].map(([x, y, kind, owner, units]) => [x, y, kind, owner, owner === 1 ? 40 : owner === 2 ? 36 : units + Math.floor(this.random() * 5)]);
    } else rows = this.arena.rules.duelMaps[this.mapId].nodes.map((n) => n.slice());
    this.nodes = rows.map(([x, y, type, owner, units], id) => ({ id, x, y, type, owner, units: units + (owner && this.players[owner].hero === "lyra" ? 18 : 0), feature: this.mode === "duel" && this.arena.rules.duelMaps[this.mapId].portals.flat().includes(id) ? "gate" : null, level: 1, progress: 0, shield_until: 0, shield_factor: 0.2, disabled_until: 0 }));
    this.arena.storage.run("UPDATE matches SET status='countdown',host_hero=?,guest_hero=? WHERE id=?", this.players[1].hero, this.players[2].hero, this.id);
    this.arena.wake();
  }
  production(n) {
    if (!n.owner || n.disabled_until > this.elapsed) return 0;
    let rate = this.arena.rules.stations[n.type].rate * (1 + (n.level - 1) * 0.5);
    if (this.players[n.owner].hero === "rook") rate *= 1.18;
    if (this.stats[n.owner].overclock > this.elapsed) rate *= 2;
    return rate;
  }
  defense(n) {
    if (n.disabled_until > this.elapsed) return 1;
    let factor = (n.type === "fort" ? 0.75 : 1) * (1 - (n.level - 1) * 0.05);
    if (n.owner && this.players[n.owner].hero === "atlas") factor *= 0.85;
    if (n.shield_until > this.elapsed) factor *= n.shield_factor;
    return Math.max(0.1, factor);
  }
  fleetSpeed(f) {
    let speed = 0.17;
    if (this.env === "ion") speed *= 1.3;
    if (this.env === "storm" && this.elapsed % 28 >= 22) speed *= 0.45;
    if (this.players[f.owner].hero === "nova") speed *= 1.15;
    if (this.stats[f.owner].boost > this.elapsed) speed *= 2.5;
    return speed;
  }
  send(role, source, target, pct = 0.5, amount = null) {
    if (source.owner !== role || source === target || this.fleets.length >= 120) return false;
    const count = amount === null ? Math.floor(source.units * pct) : Math.min(Math.floor(source.units), Math.floor(amount));
    if (count < 1) return false;
    source.units -= count;
    const warp = this.mode === "duel" && this.arena.rules.duelMaps[this.mapId].portals.some(([a, b]) => a === source.id && b === target.id || b === source.id && a === target.id);
    this.fleets.push({ id: ++this.fleetSeq, from: { x: source.x, y: source.y }, x: source.x, y: source.y, p: 0, warp, dist: warp ? 0.07 : distance(source, target), target: target.id, owner: role, count, phase: this.random() * 6.28 });
    this.stats[role].sent += count;
    this.emit("send", role, source.id);
    return true;
  }
  command(uid, body) {
    const role = this.role(uid);
    if (!role) throw new GameError("你不属于这场行动。", 403);
    if (this.phase !== "playing") throw new GameError("战斗开始后才能下达指令。", 409);
    if (Object.keys(body).some((k) => !["type", "source", "target", "pct", "slot"].includes(k))) throw new GameError("只接受合法的舰队指令，不接受客户端分数、时钟或战场状态。");
    const node = (key) => {
      const id = body[key];
      if (!Number.isInteger(id) || id < 0 || id >= this.nodes.length) throw new GameError("请选择有效的空间站。");
      return this.nodes[id];
    };
    if (body.type === "send") {
      const source = node("source"), target = node("target"), pct = body.pct ?? 0.5;
      if (source.owner !== role) throw new GameError("只能指挥己方空间站。", 403);
      if (![0.25, 0.5, 0.75, 1].includes(pct)) throw new GameError("出兵比例必须为 25%、50%、75% 或 100%。");
      if (!this.send(role, source, target, pct)) throw new GameError("舰船不足、目标无效，或已达到舰队上限。");
    } else if (body.type === "upgrade") {
      const n = node("source"), cost = n.level === 1 ? 18 : 30;
      if (n.owner !== role) throw new GameError("请选择己方空间站。", 403);
      if (n.level >= 3 || n.units < cost) throw new GameError("当前无法升级这个空间站。");
      n.units -= cost;
      n.level++;
      this.emit("upgrade", role, n.id, `${n.level} 级`);
    } else if (body.type === "cast") {
      const slot = body.slot;
      if (!Number.isInteger(slot) || slot < 0 || slot > 2) throw new GameError("请选择有效的战术。");
      const n = slot < 2 ? node("target") : null, stats = this.stats[role], hero = this.players[role].hero, ability = this.arena.heroes[hero];
      if (n && n.owner !== role) throw new GameError("这个战术需要指定己方空间站。");
      const cost = slot < 2 ? 30 : ability.cost, cooldown = slot === 0 ? 18 : slot === 1 ? 20 : ability.cd;
      if (stats.charge < cost || stats.cd[slot] > this.elapsed) throw new GameError("战术仍在冷却，或能量不足。");
      const enemyFleets = this.fleets.filter((f) => f.owner !== role), own = this.nodes.filter((n2) => n2.owner === role);
      if (slot === 2 && hero === "orion" && !enemyFleets.length) throw new GameError("没有可转化的敌方舰队，未消耗能量。");
      stats.charge -= cost;
      stats.cd[slot] = this.elapsed + cooldown;
      if (slot === 0) n.units += 20;
      else if (slot === 1) {
        n.shield_until = this.elapsed + 10;
        n.shield_factor = 0.2;
      } else if (hero === "nova") stats.boost = this.elapsed + 8;
      else if (hero === "atlas") for (const n2 of own) {
        n2.shield_until = this.elapsed + 7;
        n2.shield_factor = 0.15;
      }
      else if (hero === "rook") stats.overclock = this.elapsed + 9;
      else if (hero === "lyra") own.sort((a, b) => a.units - b.units).slice(0, 5).forEach((n2) => n2.units += 14);
      else if (hero === "nyx") {
        enemyFleets.forEach((f) => f.count -= Math.ceil(f.count * 0.35));
        this.nodes.filter((n2) => n2.owner && n2.owner !== role).forEach((n2) => n2.disabled_until = this.elapsed + 6);
      } else if (hero === "orion") {
        const f = enemyFleets.reduce((a, b) => a.count > b.count ? a : b);
        if (f.count <= 50) f.owner = role;
        else {
          f.count -= 50;
          this.fleets.push({ ...f, id: ++this.fleetSeq, owner: role, count: 50 });
        }
      }
      this.emit("cast", role, n?.id ?? null, ["紧急补给", "壁垒护盾", ability.ability][slot]);
    } else throw new GameError("未知指令。");
  }
  arrival(f, n) {
    if (f.owner === n.owner) {
      n.units = Math.min(999, n.units + f.count);
      return;
    }
    n.units -= f.count * this.defense(n);
    if (n.units < -1e-4) {
      const old = n.owner;
      n.owner = f.owner;
      n.units = Math.max(1, Math.floor(-n.units));
      n.progress = 0;
      n.disabled_until = 0;
      n.shield_until = 0;
      this.stats[f.owner].captured.add(n.id);
      if (this.players[f.owner].hero === "nyx") this.stats[f.owner].charge = Math.min(100, this.stats[f.owner].charge + 12);
      if (old) this.stats[old].losses++;
      this.emit("capture", f.owner, n.id, "空间站已占领");
    }
  }
  thinkAI() {
    const own = this.nodes.filter((n) => n.owner === 2).sort((a, b) => b.units - a.units);
    let moves = 0;
    for (const a of own) {
      if (a.units < 15 || moves >= 2) continue;
      let target = null, value = -Infinity, need = 0;
      for (const n of this.nodes) {
        if (n.owner === 2) continue;
        const incoming = this.fleets.filter((f) => f.owner === 2 && f.target === n.id).reduce((s, f) => s + f.count, 0), dist = distance(a, n), future = n.owner ? this.production(n) * dist / 0.19 : 0, required = (n.units + future + 3) / this.defense(n) - incoming;
        if (required < 1 || required >= a.units * 0.75) continue;
        const score = 45 - dist * 45 - required * 0.3 + (n.type === "yard" ? 12 : n.type === "relay" ? 5 : 0) + (n.owner === 1 ? 9 : 0);
        if (score > value) {
          target = n;
          value = score;
          need = required;
        }
      }
      if (target) {
        this.send(2, a, target, 0.5, Math.min(a.units * 0.78, Math.max(need + 3, a.units * 0.55)));
        moves++;
      } else if (own.length > 1 && a.units > 28) {
        const others = this.nodes.filter((n) => n.owner !== 2);
        if (others.length) {
          const nearest = (n) => Math.min(...others.map((e) => distance(n, e)));
          const front = own.reduce((a2, b) => nearest(a2) < nearest(b) ? a2 : b);
          if (front !== a && a.units > front.units * 0.75 && this.random() < 0.7) {
            this.send(2, a, front, 0.6);
            moves++;
          }
        }
      }
    }
  }
  finish(winner, reason, interrupted = false) {
    if (!ACTIVE.has(this.phase)) return;
    this.outcome = this.arena.storage.settle(this, winner, reason, interrupted);
    this.phase = interrupted ? "interrupted" : "finished";
    this.finishedAt = this.arena.clock();
  }
  resign(uid) {
    const role = this.role(uid);
    if (!role) throw new GameError("你不在这个房间中。", 403);
    if (this.phase === "waiting") {
      this.phase = "cancelled";
      this.outcome = { reason: "房间已关闭，段位积分未改变。" };
      this.finishedAt = this.arena.clock();
      this.arena.storage.run("UPDATE matches SET status='cancelled',finished=?,reason=?,result_json=? WHERE id=?", now(), this.outcome.reason, JSON.stringify(this.outcome), this.id);
    } else if (["playing", "countdown"].includes(this.phase)) this.finish(3 - role, this.mode === "duel" ? `${this.players[role].handle} 已认输。` : "本次每日竞速已放弃。");
  }
  tick() {
    this.elapsed += STEP;
    for (const n of this.nodes) if (n.owner) {
      const rate = this.production(n);
      n.units = Math.min(260 + (n.level - 1) * 100, n.units + STEP * rate);
      n.progress = (n.progress + STEP * rate) % 1;
    }
    for (const role of [1, 2]) {
      const stats = this.stats[role], relays = this.nodes.filter((n) => n.owner === role && n.type === "relay").length;
      stats.charge = Math.min(100, stats.charge + STEP * (2.3 + relays * 0.8) * (this.players[role].hero === "orion" ? 1.3 : 1));
    }
    const moving = [];
    for (const f of this.fleets) {
      if (f.count <= 0) continue;
      const n = this.nodes[f.target];
      f.p += STEP * this.fleetSpeed(f) / f.dist;
      f.x = f.from.x + (n.x - f.from.x) * f.p;
      f.y = f.from.y + (n.y - f.from.y) * f.p;
      if (f.p >= 1 - 0.03 / f.dist) this.arrival(f, n);
      else moving.push(f);
    }
    this.fleets = moving;
    for (let i = 0; i < this.fleets.length; i++) {
      const a = this.fleets[i];
      if (a.count <= 0) continue;
      for (const b of this.fleets.slice(i + 1)) {
        if (b.count <= 0 || a.warp || b.warp || a.owner === b.owner || distance(a, b) > 0.014) continue;
        const lost = Math.min(a.count, b.count);
        a.count -= lost;
        b.count -= lost;
        if (a.count <= 0) break;
      }
    }
    this.fleets = this.fleets.filter((f) => f.count > 0);
    if (this.mode === "signal" && this.elapsed >= this.aiTimer) {
      this.aiTimer = this.elapsed + 2.9;
      this.thinkAI();
    }
    const alive = new Set([...this.nodes.map((n) => n.owner), ...this.fleets.map((f) => f.owner)]);
    if (!alive.has(1)) this.finish(2, "最后一支舰队已被击毁。");
    else if (!alive.has(2)) this.finish(1, "敌方空间站与舰队已全部肃清。");
    else if (this.elapsed >= LIMIT) {
      if (this.mode === "signal") this.finish(2, "三分钟竞速窗口已结束，未能完成清场。");
      else {
        const power = (role) => [this.nodes.filter((n) => n.owner === role).length, Math.round(this.nodes.filter((n) => n.owner === role).reduce((s, n) => s + n.units, 0) + this.fleets.filter((f) => f.owner === role).reduce((s, f) => s + f.count, 0))];
        const a = power(1), b = power(2), difference = a[0] - b[0] || a[1] - b[1], winner = difference > 0 ? 1 : difference < 0 ? 2 : 0;
        this.finish(winner, winner ? "时间到：空间站较多者获胜；相同则比较总舰船数。" : "时间到：双方空间站及舰船数相同，本局平手。");
      }
    }
  }
  advance(time) {
    if (this.phase === "waiting") {
      if (time - this.created > 900 || Object.values(this.players).some((p) => p.id && time - (this.seen.get(p.id) ?? this.created) > 45)) this.resign(this.players[1].id);
      return;
    }
    if (this.phase === "countdown") {
      if (time < this.startAt) return;
      this.phase = "playing";
      this.arena.storage.run("UPDATE matches SET status='playing' WHERE id=?", this.id);
    }
    if (this.phase !== "playing") return;
    if (time - this.lastStep > 15) {
      this.finish(0, "服务暂时中断，本局已取消，段位积分未改变。", true);
      return;
    }
    const ticks = Math.min(200, Math.max(0, Math.floor((time - this.lastStep) / STEP)));
    for (let i = 0; i < ticks && this.phase === "playing"; i++) {
      this.lastStep += STEP;
      this.tick();
    }
    if (this.phase === "playing") {
      const disconnected = Object.keys(this.players).map(Number).filter((r) => this.players[r].id && time - (this.seen.get(this.players[r].id) ?? this.startAt) > 45);
      if (disconnected.length && this.mode === "duel" && Object.values(this.players).every((p) => time - (this.seen.get(p.id) ?? this.startAt) > 10)) this.finish(0, "双方均已断线，本局取消，段位积分未改变。", true);
      else if (disconnected.length) this.finish(3 - disconnected[0], "断线重连的 45 秒宽限期已结束。");
    }
  }
  snapshot(uid) {
    const role = this.role(uid);
    if (!role) throw new GameError("只有参与本局的指挥官可以查看战场。", 403);
    const time = this.arena.clock(), stats = this.stats[role];
    const players = Object.fromEntries(Object.entries(this.players).map(([r, p]) => [r, { ...p, connected: !p.id || time - (this.seen.get(p.id) ?? 0) < 10 }]));
    return {
      id: this.id,
      stamp: this.arena.stamp(),
      code: this.code,
      mode: this.mode,
      day: this.day,
      seed: this.seed,
      phase: this.phase,
      public: this.public,
      viewerRole: role,
      players,
      countdown: this.phase === "countdown" ? Math.max(0, Math.ceil(this.startAt - time)) : 0,
      time: round(this.elapsed, 3),
      limit: LIMIT,
      env: this.env,
      map: this.mode === "duel" ? { id: this.mapId, name: this.arena.rules.duelMaps[this.mapId].name, width: this.arena.rules.duelMaps[this.mapId].width, height: this.arena.rules.duelMaps[this.mapId].height, portals: this.arena.rules.duelMaps[this.mapId].portals, count: this.arena.rules.duelMaps[this.mapId].nodes.length } : null,
      mapRevision: this.mapRevision,
      nodes: this.nodes.map((n) => {
        const { shield_until, disabled_until, ...rest } = n;
        for (const k in rest) if (typeof rest[k] === "number") rest[k] = round(rest[k], 3);
        return { ...rest, shield: Math.max(0, round(shield_until - this.elapsed)), disabled: Math.max(0, round(disabled_until - this.elapsed)), production: round(this.production(n), 4), defense: round(this.defense(n), 4) };
      }),
      fleets: this.fleets.map((f) => ({ ...f, speed: this.fleetSpeed(f), x: round(f.x, 5), y: round(f.y, 5), p: round(f.p, 5) })),
      charge: round(stats.charge),
      cooldowns: stats.cd.map((cd) => Math.max(0, round(cd - this.elapsed))),
      boost: Math.max(0, stats.boost - this.elapsed),
      overclock: Math.max(0, stats.overclock - this.elapsed),
      score: stats.captured.size * 100,
      stats: { captures: stats.captured.size, losses: stats.losses, shipsSent: stats.sent },
      events: this.events,
      result: this.outcome
    };
  }
}
export class Arena {
  constructor(storage, rules, { clock = now, wake = () => {
  } } = {}) {
    this.storage = storage;
    this.rules = rules;
    this.heroes = Object.fromEntries(rules.commanders.filter((h) => ["nova", "atlas", "nyx", "rook", "lyra", "orion"].includes(h.id)).map((h) => [h.id, h]));
    this.clock = clock;
    this.wake = wake;
    this.matches = new Map();
    this.lastStamp = 0;
  }
  stamp() {
    return this.lastStamp = Math.max(this.clock(), this.lastStamp + 1e-6);
  }
  active(uid) {
    return [...this.matches.values()].find((m) => m.role(uid) && ACTIVE.has(m.phase)) ?? null;
  }
  async create(user, mode, isPublic = false) {
    const day = utcDay(), seed = mode === "signal" ? await dailySeed(day) : crypto.getRandomValues(new Uint32Array(1))[0];
    const active = this.active(user.id);
    if (active) throw new GameError("已有进行中的行动，请先继续或结束它。", 409, { activeMatchId: active.id });
    if ([...this.matches.values()].filter((m) => ACTIVE.has(m.phase)).length >= 24) throw new GameError("当前竞技场已达到 24 场行动的上限，请稍后重试。", 503);
    const id = randomHex(12);
    let code;
    do {
      code = Array.from(crypto.getRandomValues(new Uint8Array(8)), (n) => CODE_ALPHABET[n % CODE_ALPHABET.length]).join("");
    } while (this.storage.one("SELECT id FROM matches WHERE code=?", code));
    const match = new Match(this, id, code, mode, user, day, seed, isPublic);
    this.storage.run("INSERT INTO matches(id,code,mode,day,seed,status,public,host_id,created) VALUES(?,?,?,?,?,?,?,?,?)", id, code, mode, day, seed, "waiting", isPublic ? 1 : 0, user.id, now());
    this.matches.set(id, match);
    if (mode === "signal") {
      match.players[1].ready = true;
      match.begin();
    }
    this.wake();
    return match;
  }
  join(user, code) {
    code = code.toUpperCase().replace(/[^ABCDEFGHJKLMNPQRSTUVWXYZ23456789]/g, "");
    const match = [...this.matches.values()].find((m) => m.code === code);
    if (!match) throw new GameError("房间不存在、已过期，或属于重启前的服务。", 404);
    match.advance(this.clock());
    if (match.role(user.id)) return match;
    const active = this.active(user.id);
    if (active) throw new GameError("你已有进行中的行动。", 409, { activeMatchId: active.id });
    if (match.mode !== "duel" || match.phase !== "waiting" || match.players[2]) throw new GameError("房间已满，或对决已开始。", 409);
    match.players[2] = { ...publicUser(user), hero: "nova", ready: false };
    match.seen.set(user.id, this.clock());
    this.storage.run("UPDATE matches SET guest_id=? WHERE id=?", user.id, match.id);
    this.wake();
    return match;
  }
  async quick(user) {
    const active = this.active(user.id);
    if (active) return active;
    const match = [...this.matches.values()].find((m) => m.mode === "duel" && m.public && m.phase === "waiting" && !m.players[2] && m.players[1].id !== user.id && this.clock() - (m.seen.get(m.players[1].id) ?? 0) < 15 && this.clock() - m.created < 900);
    return match ? this.join(user, match.code) : this.create(user, "duel", true);
  }
  get(id, uid) {
    const match = this.matches.get(id);
    if (!match) throw new GameError("这场实时行动已结束或因服务重启而取消；已结算战绩仍保存在服务器。", 404);
    if (!match.role(uid)) throw new GameError("这是其他指挥官的行动。", 403);
    return match;
  }
  advance() {
    const time = this.clock();
    for (const [id, m] of this.matches) {
      try {
        m.advance(time);
      } catch (error) {
        console.error("权威模拟异常，本局作废。", error.name);
        m.finish(0, "战场模拟异常，本局取消，段位积分未改变。", true);
      }
      if (!ACTIVE.has(m.phase) && time - (m.finishedAt ?? time) > 600) this.matches.delete(id);
    }
  }
}
