const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

app.use(express.json());
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const users = new Map();
const rooms = new Map();

app.get('/health', (req, res) => res.json({ status: 'ok' }));

app.post('/api/set-password', async (req, res) => {
  const { phoneNumber, password } = req.body;
  if (!phoneNumber || !password) return res.json({ success: false });
  const hash = await bcrypt.hash(password, 10);
  const user = users.get(phoneNumber) || {};
  user.passwordHash = hash;
  users.set(phoneNumber, user);
  res.json({ success: true });
});

app.post('/api/verify-password', async (req, res) => {
  const { phoneNumber, password } = req.body;
  if (!phoneNumber || !password) return res.json({ success: false });
  const user = users.get(phoneNumber);
  if (!user || !user.passwordHash) return res.json({ success: false });
  const ok = await bcrypt.compare(password, user.passwordHash);
  res.json({ success: ok, name: user.name || '' });
});

io.on('connection', (socket) => {

  socket.on('user:register', ({ phoneNumber, name }) => {
    const existing = users.get(phoneNumber) || {};
    users.set(phoneNumber, { ...existing, name, socketId: socket.id, inCall: false });
    socket.data.phoneNumber = phoneNumber;
    socket.emit('user:registered', { success: true });
    broadcastUsers();
  });

  socket.on('user:update-name', ({ phoneNumber, name }) => {
    const u = users.get(phoneNumber);
    if (u) { u.name = name; socket.emit('user:name-updated', { name }); broadcastUsers(); }
  });

  socket.on('call:initiate', ({ targetNumber, callerNumber, callerName }) => {
    const target = users.get(targetNumber);
    if (!target?.socketId) return socket.emit('call:error', { message: 'User not online' });
    if (target.inCall) return socket.emit('call:error', { message: 'User is in a call' });
    io.to(target.socketId).emit('call:incoming', { callerNumber, callerName, callerSocketId: socket.id, isGroup: false });
  });

  socket.on('call:accept', ({ callerSocketId }) => {
    io.to(callerSocketId).emit('call:accepted', { answererSocketId: socket.id });
    setInCall(socket.data.phoneNumber, true);
    const callerNum = findNumBySocketId(callerSocketId);
    if (callerNum) setInCall(callerNum, true);
    broadcastUsers();
  });

  socket.on('call:reject', ({ callerSocketId }) => {
    io.to(callerSocketId).emit('call:rejected');
  });

  socket.on('call:end', ({ targetSocketId }) => {
    io.to(targetSocketId).emit('call:ended');
    setInCall(socket.data.phoneNumber, false);
    const num = findNumBySocketId(targetSocketId);
    if (num) setInCall(num, false);
    broadcastUsers();
  });

  socket.on('group:create', ({ roomId, creatorNumber, inviteNumbers }) => {
    rooms.set(roomId, new Set([socket.id]));
    setInCall(creatorNumber, true);
    inviteNumbers.forEach(num => {
      const u = users.get(num);
      if (u?.socketId) io.to(u.socketId).emit('call:incoming', {
        callerNumber: creatorNumber,
        callerName: users.get(creatorNumber)?.name || creatorNumber,
        callerSocketId: socket.id, roomId, isGroup: true,
        totalInvited: inviteNumbers.length
      });
    });
    broadcastUsers();
  });

  socket.on('group:join', ({ roomId, phoneNumber }) => {
    const room = rooms.get(roomId);
    if (!room) return;
    room.add(socket.id);
    setInCall(phoneNumber, true);
    const participants = [...room].map(sid => {
      const num = findNumBySocketId(sid);
      return { socketId: sid, phoneNumber: num, name: users.get(num)?.name };
    });
    socket.emit('group:participants', { participants });
    room.forEach(sid => {
      if (sid !== socket.id) io.to(sid).emit('group:user-joined', {
        socketId: socket.id, phoneNumber, name: users.get(phoneNumber)?.name
      });
    });
    broadcastUsers();
  });

  socket.on('group:leave', ({ roomId, phoneNumber }) => {
    const room = rooms.get(roomId);
    if (!room) return;
    room.delete(socket.id);
    setInCall(phoneNumber, false);
    room.forEach(sid => io.to(sid).emit('group:user-left', { socketId: socket.id, phoneNumber }));
    if (room.size === 0) rooms.delete(roomId);
    broadcastUsers();
  });

  socket.on('webrtc:video-call', ({ targetNumber, callerNumber, callerName, sdp }) => {
    const target = users.get(targetNumber);
    if (!target?.socketId) return socket.emit('call:error', { message: 'User not online' });
    io.to(target.socketId).emit('webrtc:video-incoming', { callerNumber, callerName, callerSocketId: socket.id, sdp });
  });

  socket.on('webrtc:video-answer', ({ targetSocketId, sdp }) => {
    io.to(targetSocketId).emit('webrtc:video-answer', { sdp, fromSocketId: socket.id });
  });

  socket.on('webrtc:offer', ({ targetSocketId, sdp, roomId }) => {
    io.to(targetSocketId).emit('webrtc:offer', { sdp, fromSocketId: socket.id, roomId });
  });

  socket.on('webrtc:answer', ({ targetSocketId, sdp }) => {
    io.to(targetSocketId).emit('webrtc:answer', { sdp, fromSocketId: socket.id });
  });

  socket.on('webrtc:ice-candidate', ({ targetSocketId, candidate }) => {
    io.to(targetSocketId).emit('webrtc:ice-candidate', { candidate, fromSocketId: socket.id });
  });

  socket.on('message:send', ({ senderNumber, senderName, text, time }) => {
    io.emit('message:broadcast', { senderNumber, senderName, text, time });
  });

  socket.on('disconnect', () => {
    const phoneNumber = socket.data.phoneNumber;
    if (phoneNumber) {
      const u = users.get(phoneNumber);
      if (u) { u.socketId = null; u.inCall = false; }
    }
    rooms.forEach((room) => {
      if (room.has(socket.id)) {
        room.delete(socket.id);
        room.forEach(sid => io.to(sid).emit('group:user-left', { socketId: socket.id }));
      }
    });
    broadcastUsers();
  });
});

function setInCall(num, val) { const u = users.get(num); if (u) u.inCall = val; }
function findNumBySocketId(sid) {
  return [...users.entries()].find(([,v]) => v.socketId === sid)?.[0];
}
function broadcastUsers() {
  const list = [...users.entries()]
    .filter(([,v]) => v.socketId)
    .map(([phoneNumber, v]) => ({ phoneNumber, name: v.name, inCall: v.inCall }));
  io.emit('users:updated', list);
}

const PORT = process.env.PORT || 8080;
server.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
