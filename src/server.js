require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const helmet = require('helmet');
const cors = require('cors');

const app = express();
app.use(helmet());
app.use(cors());
app.use(express.json());

app.get('/health', (req, res) => {
  res.json({ 
      status: 'ok',
          pid: process.pid,
              uptime: process.uptime(),
                  timestamp: new Date().toISOString()
                    });
                    });

                    const server = http.createServer(app);

                    const io = new Server(server, {
                      cors: { origin: '*' },
                        transports: ['websocket'],
                          pingInterval: 25000,
                            pingTimeout: 60000,
                            });

                            const users = new Map();

                            io.on('connection', (socket) => {
                              console.log(`✅ Connected: ${socket.id}`);

                                socket.on('register', (userId) => {
                                    users.set(userId, socket.id);
                                        socket.userId = userId;
                                            socket.emit('registered', { success: true, socketId: socket.id });
                                                console.log(`👤 Registered: ${userId}`);
                                                  });

                                                    socket.on('call:initiate', ({ targetUserId, callerId, callerName }) => {
                                                        const targetSocketId = users.get(targetUserId);
                                                            if (!targetSocketId) {
                                                                  socket.emit('call:error', { message: 'User not available' });
                                                                        return;
                                                                            }
                                                                                io.to(targetSocketId).emit('call:incoming', {
                                                                                      callerId,
                                                                                            callerName,
                                                                                                  callerSocketId: socket.id
                                                                                                      });
                                                                                                        });

                                                                                                          socket.on('call:accept', ({ callerSocketId }) => {
                                                                                                              io.to(callerSocketId).emit('call:accepted', {
                                                                                                                    answererSocketId: socket.id
                                                                                                                        });
                                                                                                                          });

                                                                                                                            socket.on('call:reject', ({ callerSocketId }) => {
                                                                                                                                io.to(callerSocketId).emit('call:rejected');
                                                                                                                                  });

                                                                                                                                    socket.on('webrtc:offer', ({ targetSocketId, sdp }) => {
                                                                                                                                        io.to(targetSocketId).emit('webrtc:offer', { 
                                                                                                                                              sdp, 
                                                                                                                                                    fromSocketId: socket.id 
                                                                                                                                                        });
                                                                                                                                                          });

                                                                                                                                                            socket.on('webrtc:answer', ({ targetSocketId, sdp }) => {
                                                                                                                                                                io.to(targetSocketId).emit('webrtc:answer', { sdp });
                                                                                                                                                                  });

                                                                                                                                                                    socket.on('webrtc:ice-candidate', ({ targetSocketId, candidate }) => {
                                                                                                                                                                        io.to(targetSocketId).emit('webrtc:ice-candidate', { candidate });
                                                                                                                                                                          });

                                                                                                                                                                            socket.on('call:end', ({ targetSocketId }) => {
                                                                                                                                                                                io.to(targetSocketId).emit('call:ended');
                                                                                                                                                                                  });

                                                                                                                                                                                    socket.on('disconnect', () => {
                                                                                                                                                                                        if (socket.userId) {
                                                                                                                                                                                              users.delete(socket.userId);
                                                                                                                                                                                                    console.log(`❌ Disconnected: ${socket.userId}`);
                                                                                                                                                                                                        }
                                                                                                                                                                                                          });
                                                                                                                                                                                                          });

                                                                                                                                                                                                          const PORT = process.env.PORT || 3000;
                                                                                                                                                                                                          server.listen(PORT, () => {
                                                                                                                                                                                                            console.log(`🚀 Server running on port ${PORT}`);
                                                                                                                                                                                                            });