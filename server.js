"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const WebSocket = require("ws");

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "0.0.0.0";
const DB_PATH = process.env.DB_PATH || path.join(__dirname, "data.json");
const MAX_CHAT = 500;
const rooms = new Map();
const clients = new Map();
let db = { users: {}, friendships: {} };

function loadDb() {
  try {
    if (fs.existsSync(DB_PATH)) db = JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
  } catch (e) {
    console.error("Database read error:", e.message);
  }
}
function saveDb() {
  const tmp = DB_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_PATH);
}
function cleanName(v) {
  return String(v || "Player").replace(/[<>\\r\\n]/g, "").trim().slice(0, 20) || "Player";
}
function send(ws, obj) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}
function roomPlayers(room) {
  const out = [];
  for (const [id, c] of clients) {
    if (c.room === room) out.push({ id, name: c.name, pos: c.pos });
  }
  return out;
}
function broadcastRoom(room, obj, except = null) {
  for (const [id, c] of clients) {
    if (c.room === room && id !== except) send(c.ws, obj);
  }
}
function userFor(id) {
  if (!db.users[id]) db.users[id] = { name: "Player", coins: 2500, vip: 0, friends: [] };
  return db.users[id];
}
function error(ws, message) { send(ws, { type: "error", message }); }

loadDb();
const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true, service: "friends-club", online: clients.size, rooms: [...rooms.keys()] }));
  }
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("Friends Club server is running. WebSocket endpoint is this host.");
});
const wss = new WebSocket.Server({ server, maxPayload: 16 * 1024 });

wss.on("connection", (ws) => {
  const id = crypto.randomUUID();
  const client = { id, ws, name: "Player", room: "island", pos: [0, 0, 2], joined: false };
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });

  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return error(ws, "Invalid JSON"); }
    if (!msg || typeof msg.type !== "string") return error(ws, "Invalid message");

    if (msg.type === "login") {
      if (client.joined) return;
      client.name = cleanName(msg.name);
      client.joined = true;
      clients.set(id, client);
      const user = userFor(id);
      user.name = client.name;
      saveDb();
      send(ws, { type: "welcome", id, name: client.name, coins: user.coins, vip: user.vip });
      send(ws, { type: "players", players: roomPlayers(client.room) });
      broadcastRoom(client.room, { type: "player_join", player: { id, name: client.name, pos: client.pos } }, id);
      return;
    }
    if (!client.joined) return error(ws, "Login first");

    switch (msg.type) {
      case "move": {
        if (!Array.isArray(msg.pos) || msg.pos.length !== 3) return;
        const p = msg.pos.map(Number);
        if (!p.every(Number.isFinite)) return;
        client.pos = [Math.max(-4.2, Math.min(4.2, p[0])), 0, Math.max(-4.2, Math.min(4.2, p[2]))];
        if (typeof msg.room === "string" && msg.room.length <= 32 && msg.room !== client.room) {
          const old = client.room;
          broadcastRoom(old, { type: "player_leave", id });
          client.room = msg.room.replace(/[^a-zA-Z0-9_-]/g, "");
          if (!client.room) client.room = "island";
          send(ws, { type: "players", players: roomPlayers(client.room) });
          broadcastRoom(client.room, { type: "player_join", player: { id, name: client.name, pos: client.pos } }, id);
        }
        broadcastRoom(client.room, { type: "player_move", player: { id, name: client.name, pos: client.pos } }, id);
        break;
      }
      case "chat": {
        const text = String(msg.text || "").trim().slice(0, 300);
        if (!text) return;
        broadcastRoom(client.room, { type: "chat", id, name: client.name, text, at: Date.now() });
        send(ws, { type: "chat", id, name: client.name, text, at: Date.now() });
        break;
      }
      case "get_rooms": {
        const names = new Set(["island", ...[...clients.values()].map(c => c.room)]);
        send(ws, { type: "room_list", rooms: [...names].map(name => ({ name, players: roomPlayers(name).length })) });
        break;
      }
      case "join_room": {
        const next = String(msg.room || "island").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "island";
        if (next !== client.room) {
          broadcastRoom(client.room, { type: "player_leave", id });
          client.room = next;
          send(ws, { type: "players", players: roomPlayers(next) });
          broadcastRoom(next, { type: "player_join", player: { id, name: client.name, pos: client.pos } }, id);
        }
        send(ws, { type: "room_joined", room: client.room });
        break;
      }
      case "get_profile": {
        const u = userFor(id);
        send(ws, { type: "profile", id, name: u.name, coins: u.coins, vip: u.vip, friends: u.friends });
        break;
      }
      case "get_friends": {
        const u = userFor(id);
        send(ws, { type: "friend_list", friends: u.friends.map(fid => ({ id: fid, name: db.users[fid]?.name || "Unknown" })) });
        break;
      }
      case "add_friend": {
        const target = String(msg.friend_id || "");
        if (!db.users[target] || target === id) return error(ws, "Friend not found");
        const u = userFor(id);
        if (!u.friends.includes(target)) u.friends.push(target);
        saveDb();
        send(ws, { type: "friend_list", friends: u.friends.map(fid => ({ id: fid, name: db.users[fid]?.name || "Unknown" })) });
        break;
      }
      case "send_gift": {
        const cost = Math.max(1, Math.min(10000, Number(msg.cost) || 50));
        const u = userFor(id);
        if (u.coins < cost) return error(ws, "Not enough coins");
        u.coins -= cost;
        saveDb();
        send(ws, { type: "gift_result", message: "Gift sent (demo item)", coins: u.coins });
        send(ws, { type: "profile", coins: u.coins, vip: u.vip });
        break;
      }
      case "voice_signal": {
        const target = clients.get(String(msg.to || ""));
        if (!target || target.room !== client.room) return error(ws, "Voice peer is not in this room");
        send(target.ws, { type: "voice_signal", from: id, signal: msg.signal || {} });
        break;
      }
      default:
        error(ws, "Unknown action: " + msg.type);
    }
  });

  ws.on("close", () => {
    if (!client.joined) return;
    clients.delete(id);
    broadcastRoom(client.room, { type: "player_leave", id });
  });
  ws.on("error", () => {});
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, HOST, () => {
  console.log(`Friends Club server listening on ${HOST}:${PORT}`);
});
process.on("SIGINT", () => { clearInterval(heartbeat); saveDb(); server.close(() => process.exit(0)); });
process.on("SIGTERM", () => { clearInterval(heartbeat); saveDb(); server.close(() => process.exit(0)); });
