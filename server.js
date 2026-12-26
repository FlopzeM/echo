const express = require("express");
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data", "echo.json");

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

function ensureStore() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  if (!fs.existsSync(DATA_FILE)) {
    fs.writeFileSync(DATA_FILE, JSON.stringify({ users: [], sessions: [], friendships: [], messages: [], groups: [] }, null, 2));
  }
}
ensureStore();

function load() {
  try {
    const d = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    return { users: d.users || [], sessions: d.sessions || [], friendships: d.friendships || [], messages: d.messages || [], groups: d.groups || [] };
  } catch (e) {
    console.error("Could not read data store:", e.message);
    return { users: [], sessions: [], friendships: [], messages: [], groups: [] };
  }
}
let db = load();
let saveQueue = Promise.resolve();
function save() {
  const snapshot = JSON.stringify(db, null, 2);
  saveQueue = saveQueue.then(() => fs.promises.mkdir(path.dirname(DATA_FILE), { recursive: true })
    .then(() => fs.promises.writeFile(DATA_FILE + ".tmp", snapshot))
    .then(() => fs.promises.rename(DATA_FILE + ".tmp", DATA_FILE)))
    .catch(err => console.error("Save failed:", err));
  return saveQueue;
}
const id = () => crypto.randomUUID();
const cleanName = v => String(v || "").trim().replace(/\s+/g, " ").slice(0, 20);
const norm = v => String(v || "").trim().toLowerCase();
const publicUser = u => ({ id: u.id, username: u.username });
function findSession(token) {
  const s = db.sessions.find(x => x.token === token);
  return s && db.users.find(u => u.id === s.userId);
}
function friendsOf(userId) {
  return db.friendships.filter(f => f.a === userId || f.b === userId)
    .map(f => db.users.find(u => u.id === (f.a === userId ? f.b : f.a)))
    .filter(Boolean).map(u => ({ ...publicUser(u), online: online.has(u.id) }));
}
const online = new Map();

app.post("/api/register", async (req, res) => {
  const username = cleanName(req.body.username);
  const password = String(req.body.password || "");
  if (!/^[\p{L}\p{N}_ -]{2,20}$/u.test(username)) return res.status(400).json({ error: "Никнейм: от 2 до 20 символов." });
  if (password.length < 6) return res.status(400).json({ error: "Пароль должен содержать минимум 6 символов." });
  if (db.users.some(u => norm(u.username) === norm(username))) return res.status(409).json({ error: "Этот никнейм уже занят." });
  const salt = crypto.randomBytes(16).toString("hex");
  const passwordHash = crypto.scryptSync(password, salt, 64).toString("hex");
  const user = { id: id(), username, salt, passwordHash, createdAt: Date.now() };
  const token = crypto.randomBytes(32).toString("hex");
  db.users.push(user); db.sessions.push({ token, userId: user.id });
  await save();
  res.json({ token, user: publicUser(user) });
});

app.post("/api/login", async (req, res) => {
  const username = norm(req.body.username);
  const password = String(req.body.password || "");
  const user = db.users.find(u => norm(u.username) === username);
  if (!user) return res.status(401).json({ error: "Неверный никнейм или пароль." });
  const hash = crypto.scryptSync(password, user.salt, 64).toString("hex");
  if (hash !== user.passwordHash) return res.status(401).json({ error: "Неверный никнейм или пароль." });
  const token = crypto.randomBytes(32).toString("hex");
  db.sessions = db.sessions.filter(s => s.userId !== user.id);
  db.sessions.push({ token, userId: user.id });
  await save();
  res.json({ token, user: publicUser(user) });
});

app.get("/api/me", (req, res) => {
  const user = findSession(String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""));
  if (!user) return res.status(401).json({ error: "Сессия истекла." });
  res.json({ user: publicUser(user) });
});

app.post("/api/logout", async (req, res) => {
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  db.sessions = db.sessions.filter(s => s.token !== token);
  await save();
  res.json({ ok: true });
});

io.use((socket, next) => {
  const user = findSession(socket.handshake.auth && socket.handshake.auth.token);
  if (!user) return next(new Error("AUTH_REQUIRED"));
  socket.user = user;
  next();
});

io.on("connection", socket => {
  const me = socket.user;
  online.set(me.id, socket.id);
  socket.join("user:" + me.id);
  socket.emit("bootstrap", {
    me: publicUser(me),
    friends: friendsOf(me.id),
    groups: db.groups.filter(g => g.members.includes(me.id)).map(g => ({ id: g.id, name: g.name, members: g.members.length }))
  });
  for (const f of friendsOf(me.id)) io.to("user:" + f.id).emit("presence", { userId: me.id, online: true });

  socket.on("friend:add", async raw => {
    const targetName = cleanName(raw);
    const target = db.users.find(u => norm(u.username) === norm(targetName));
    if (!target) return socket.emit("notice", "Пользователь с таким никнеймом не найден. Сначала он должен зарегистрироваться.");
    if (target.id === me.id) return socket.emit("notice", "Нельзя добавить самого себя.");
    const exists = db.friendships.some(f => (f.a === me.id && f.b === target.id) || (f.a === target.id && f.b === me.id));
    if (!exists) db.friendships.push({ a: me.id, b: target.id, createdAt: Date.now() });
    await save();
    const update = userId => io.to("user:" + userId).emit("friends:update", friendsOf(userId));
    update(me.id); update(target.id);
    socket.emit("notice", "Друг добавлен.");
  });

  socket.on("chat:history", ({ withUserId, groupId } = {}) => {
    let list;
    if (groupId) {
      const group = db.groups.find(g => g.id === groupId && g.members.includes(me.id));
      if (!group) return socket.emit("notice", "Нет доступа к этой группе.");
      list = db.messages.filter(m => m.groupId === groupId);
    } else {
      const isFriend = db.friendships.some(f => (f.a === me.id && f.b === withUserId) || (f.a === withUserId && f.b === me.id));
      if (!isFriend) return socket.emit("notice", "Сначала добавьте друг друга в друзья.");
      list = db.messages.filter(m => (m.from === me.id && m.to === withUserId) || (m.from === withUserId && m.to === me.id));
    }
    socket.emit("chat:history", { withUserId, groupId, messages: list.slice(-200) });
  });

  socket.on("chat:send", async payload => {
    const text = String(payload && payload.text || "").trim().slice(0, 2000);
    if (!text) return;
    let message;
    if (payload.groupId) {
      const group = db.groups.find(g => g.id === payload.groupId && g.members.includes(me.id));
      if (!group) return socket.emit("notice", "Нет доступа к этой группе.");
      message = { id: id(), groupId: group.id, from: me.id, fromName: me.username, text, createdAt: Date.now() };
      db.messages.push(message);
      await save();
      for (const memberId of group.members) io.to("user:" + memberId).emit("chat:new", message);
    } else {
      const to = String(payload.to || "");
      const isFriend = db.friendships.some(f => (f.a === me.id && f.b === to) || (f.a === to && f.b === me.id));
      if (!isFriend) return socket.emit("notice", "Пользователь не находится в друзьях.");
      message = { id: id(), from: me.id, to, fromName: me.username, text, createdAt: Date.now() };
      db.messages.push(message);
      await save();
      io.to("user:" + me.id).to("user:" + to).emit("chat:new", message);
    }
  });

  socket.on("group:create", async payload => {
    const name = String(payload && payload.name || "").trim().slice(0, 40);
    const memberIds = Array.isArray(payload && payload.memberIds) ? payload.memberIds : [];
    const validFriends = friendsOf(me.id).map(f => f.id);
    const members = [...new Set([me.id, ...memberIds.filter(x => validFriends.includes(x))])];
    if (!name || members.length < 2) return socket.emit("notice", "Укажи название и выбери хотя бы одного друга.");
    const group = { id: id(), name, members, createdBy: me.id, createdAt: Date.now() };
    db.groups.push(group); await save();
    for (const memberId of members) io.to("user:" + memberId).emit("groups:update",
      db.groups.filter(g => g.members.includes(memberId)).map(g => ({ id: g.id, name: g.name, members: g.members.length })));
    socket.emit("notice", "Групповой чат создан.");
  });

  socket.on("disconnect", () => {
    if (online.get(me.id) === socket.id) online.delete(me.id);
    for (const f of friendsOf(me.id)) io.to("user:" + f.id).emit("presence", { userId: me.id, online: false });
  });
});

server.listen(PORT, "0.0.0.0", () => console.log("Echo v2 listening on " + PORT));
