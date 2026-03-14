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

// In-memory storage
const users = new Map();       // phoneNumber -> { name, socketId, inCall, passwordHash }
const rooms = new Map();       // roomId -> Set of socketIds
const messages = [];           // broadcast message history

// ── REST: set password ──
app.post('/api/set-password', async (req, res) => {
  const { phoneNumber, password } = req.body;
  const hash = await bcrypt.hash(password, 10);
  const user = users.get(phoneNumber);
  if (user) user.passwordHash = hash;
  else users.set(phoneNumber, { name: '', socketId: null, inCall: false, passwordHash: hash });
  res.json({ success: true });
});

// ── REST: verify password ──
app.post('/api/verify-password', async (req, res) => {
  const { phoneNumber, password } = req.body;
  const user = users.get(phoneNumber);
  if (!user || !user.passwordHash) return res.json({ success: false });
  const ok = await bcrypt.compare(password, user.passwordHash);
  res.json({ success: ok, name: user.name });
});

// ── SOCKET ──
io.on('connection', (socket) => {

  // Register user
  socket.on('user:register', ({ phoneNumber, name }) => {
    const existing = users.get(phoneNumber);
    users.set(phoneNumber, {
      name,
      socketId: socket.id,
      inCall: false,
      passwordHash: existing?.passwordHash || null
    });
    socket.data.phoneNumber = phoneNumber;
    socket.emit('user:registered', { success: true });
    broadcastUsers();
  });

  // Update name
  socket.on('user:update-name', ({ phoneNumber, name }) => {
    const user = users.get(phoneNumber);
    if (user) { user.name = name; socket.emit('user:name-updated', { name }); broadcastUsers(); }
  });

  // ── 1-to-1 CALL ──
  socket.on('call:initiate', ({ targetNumber, callerNumber, callerName }) => {
    const target = users.get(targetNumber);
    if (!target || !target.socketId) return socket.emit('call:error', { message: 'User not online' });
    if (target.inCall) return socket.emit('call:error', { message: 'User is already in a call' });
    io.to(target.socketId).emit('call:incoming', {
      callerNumber, callerName,
      callerSocketId: socket.id,
      isGroup: false
    });
  });

  socket.on('call:accept', ({ callerSocketId }) => {
    io.to(callerSocketId).emit('call:accepted', { answererSocketId: socket.id });
    setInCall(socket.data.phoneNumber, true);
    const callerNum = [...users.entries()].find(([,v]) => v.socketId === callerSocketId)?.[0];
    if (callerNum) setInCall(callerNum, true);
    broadcastUsers();
  });

  socket.on('call:reject', ({ callerSocketId }) => {
    io.to(callerSocketId).emit('call:rejected');
  });

  socket.on('call:end', ({ targetSocketId }) => {
    io.to(targetSocketId).emit('call:ended');
    setInCall(socket.data.phoneNumber, false);
    const targetNum = [...users.entries()].find(([,v]) => v.socketId === targetSocketId)?.[0];
    if (targetNum) setInCall(targetNum, false);
    broadcastUsers();
  });

  // ── GROUP CALL ──
  socket.on('group:create', ({ roomId, creatorNumber, inviteNumbers }) => {
    rooms.set(roomId, new Set([socket.id]));
    setInCall(creatorNumber, true);
    inviteNumbers.forEach(num => {
      const u = users.get(num);
      if (u && u.socketId) {
        io.to(u.socketId).emit('call:incoming', {
          callerNumber: creatorNumber,
          callerName: users.get(creatorNumber)?.name || creatorNumber,
          callerSocketId: socket.id,
          roomId, isGroup: true,
          totalInvited: inviteNumbers.length
        });
      }
    });
    broadcastUsers();
  });

  socket.on('group:join', ({ roomId, phoneNumber }) => {
    const room = rooms.get(roomId);
    if (!room) return;
    room.add(socket.id);
    setInCall(phoneNumber, true);
    const participants = [...room].map(sid => {
      const num = [...users.entries()].find(([,v]) => v.socketId === sid)?.[0];
      return { socketId: sid, phoneNumber: num, name: users.get(num)?.name };
    });
    socket.emit('group:participants', { participants });
    room.forEach(sid => {
      if (sid !== socket.id) {
        io.to(sid).emit('group:user-joined', {
          socketId: socket.id, phoneNumber,
          name: users.get(phoneNumber)?.name
        });
      }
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

  // ── VIDEO CALL ──
  socket.on('webrtc:video-call', ({ targetNumber, callerNumber, callerName, sdp }) => {
    const target = users.get(targetNumber);
    if (!target || !target.socketId) return socket.emit('call:error', { message: 'User not online' });
    io.to(target.socketId).emit('webrtc:video-incoming', {
      callerNumber, callerName,
      callerSocketId: socket.id,
      sdp
    });
  });

  socket.on('webrtc:video-answer', ({ targetSocketId, sdp }) => {
    io.to(targetSocketId).emit('webrtc:video-answer', { sdp, fromSocketId: socket.id });
  });

  // ── WEBRTC SIGNALING ──
  socket.on('webrtc:offer', ({ targetSocketId, sdp, roomId }) => {
    io.to(targetSocketId).emit('webrtc:offer', { sdp, fromSocketId: socket.id, roomId });
  });

  socket.on('webrtc:answer', ({ targetSocketId, sdp }) => {
    io.to(targetSocketId).emit('webrtc:answer', { sdp, fromSocketId: socket.id });
  });

  socket.on('webrtc:ice-candidate', ({ targetSocketId, candidate }) => {
    io.to(targetSocketId).emit('webrtc:ice-candidate', { candidate, fromSocketId: socket.id });
  });

  // ── MESSAGES ──
  socket.on('message:send', ({ senderNumber, senderName, text, time }) => {
    const msg = { senderNumber, senderName, text, time };
    messages.push(msg);
    if (messages.length > 200) messages.shift();
    io.emit('message:broadcast', msg);
  });

  // ── DISCONNECT ──
  socket.on('disconnect', () => {
    const phoneNumber = socket.data.phoneNumber;
    if (phoneNumber) {
      const user = users.get(phoneNumber);
      if (user) { user.socketId = null; user.inCall = false; }
    }
    rooms.forEach((room, roomId) => {
      if (room.has(socket.id)) {
        room.delete(socket.id);
        room.forEach(sid => io.to(sid).emit('group:user-left', { socketId: socket.id }));
        if (room.size === 0) rooms.delete(roomId);
      }
    });
    broadcastUsers();
  });
});

function setInCall(phoneNumber, val) {
  const u = users.get(phoneNumber);
  if (u) u.inCall = val;
}

function broadcastUsers() {
  const list = [...users.entries()]
    .filter(([, v]) => v.socketId)
    .map(([phoneNumber, v]) => ({ phoneNumber, name: v.name, inCall: v.inCall }));
  io.emit('users:updated', list);
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));