const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const crypto = require('crypto');

const app = express();
app.use(cors({
  origin: ['https://tambolaonline.vercel.app', 'http://localhost:3000'],
  methods: ['GET', 'POST', 'OPTIONS'],
  credentials: true
}));

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: ['https://tambolaonline.vercel.app', 'http://localhost:3000'],
    methods: ['GET', 'POST'],
    credentials: true
  },
});

// No prototype, so a client-sent name like "__proto__" can never match a room or player.
const rooms = Object.create(null);

// Helper for structured logging
const log = (level, message, data = '') => {
  console.log(`[${new Date().toISOString()}] [${level.toUpperCase()}] ${message}`, data);
};

// An uncaught error in a timer kills the process and every game on it.
const safely = (label, fn) => () => {
  try {
    fn();
  } catch (error) {
    log('error', `${label} failed:`, error);
  }
};

// Initialize the automated house room
function initializeHouseRoom() {
    const roomName = 'house';
    rooms[roomName] = {
        players: Object.create(null),
        board: Array(90).fill(false),
        numbersCalled: [],
        host: 'system',
        prizes: {},
        gameStarted: false,
        config: {
            claims: ['Early Five', 'Top Row', 'Middle Row', 'Bottom Row', 'All Corners', 'Full House'],
            callingInterval: 5000, // 5 seconds
            autoCalling: true,
        },
        autoCallTimer: null,
    };
    log('info', 'Automated house room initialized');
    io.emit('updateHouseRoomState', getGameStateForClient(rooms[roomName]));
}

initializeHouseRoom();

const HOUSE_SLOT_MS = 30 * 60 * 1000; // A game starts every half hour
const HOUSE_CLAIM_GRACE_MS = 60 * 1000; // Time to claim after the last number

// End the house game and reopen the room, so people can join the next one.
function endHouseGame() {
    log('info', '[Room: house] Game ended and reset automatically.');
    clearTimeout(rooms['house'].autoCallTimer);
    io.to('house').emit('gameOver');
    // Players still on the results screen must not receive the next game's state.
    io.in('house').socketsLeave('house');
    initializeHouseRoom();
}

// Automated game management for the house room
const currentHouseSlot = () => Math.floor(Date.now() / HOUSE_SLOT_MS);
let lastHouseSlot = currentHouseSlot();
setInterval(safely('House schedule', () => {
    const slot = currentHouseSlot();
    if (slot === lastHouseSlot) return;
    lastHouseSlot = slot;

    if (rooms['house'].gameStarted) endHouseGame();

    const room = rooms['house'];
    // With nobody still here, leave the room open instead of locking it for a game.
    const players = Object.values(room.players);
    if (players.every(player => player.disconnected)) {
        if (players.length > 0) initializeHouseRoom();
        return;
    }

    log('info', '[Room: house] New game started automatically.');
    room.gameStarted = true;
    io.to('house').emit('gameStarted');
    startAutoCalling('house');
    io.to('house').emit('updateGameState', getGameStateForClient(room));
    io.emit('updateHouseRoomState', getGameStateForClient(room));
}), 1000);

const PRIZE_SCORES = {
  'Early Five': 100,
  'Top Row': 200,
  'Middle Row': 200,
  'Bottom Row': 200,
  'All Corners': 300,
  'Full House': 500,
};

const MIN_CALLING_INTERVAL = 1000;
const MAX_CALLING_INTERVAL = 60 * 1000; // setTimeout treats very large delays as 1ms

const MAX_NAME_LENGTH = 40;

function isValidInterval(interval) {
  return Number.isFinite(interval)
    && interval >= MIN_CALLING_INTERVAL
    && interval <= MAX_CALLING_INTERVAL;
}

function isValidConfig(config) {
  return Boolean(config)
    && Array.isArray(config.claims)
    && config.claims.every(claim => Object.keys(PRIZE_SCORES).includes(claim))
    && isValidInterval(config.callingInterval);
}

// Same shape generateTicket() produces: 3 rows of 9, 5 numbers per row, no repeats.
function isValidTicket(ticket) {
  return Array.isArray(ticket)
    && ticket.length === 3
    && ticket.every(row => Array.isArray(row)
      && row.length === 9
      && row.every(num => num === null || (Number.isInteger(num) && num >= 1 && num <= 90))
      && row.filter(num => num !== null).length === 5)
    && new Set(ticket.flat().filter(num => num !== null)).size === 15;
}

// Keep only the known fields: whatever is stored here is broadcast to the whole room.
function cleanPlayerConfig(playerConfig) {
  return {
    autoStrike: Boolean(playerConfig?.autoStrike),
    autoClaim: Boolean(playerConfig?.autoClaim),
  };
}

function cleanName(playerName) {
  return typeof playerName === 'string' ? playerName.slice(0, MAX_NAME_LENGTH) : '';
}

function getRoom(roomName) {
  return typeof roomName === 'string' ? rooms[roomName] : undefined;
}

// The website's Leave button sends nothing, so a socket entering a room first
// leaves any room it was still in. Otherwise it keeps receiving the old game.
function leaveCurrentRooms(socket, nextRoomName) {
  for (const roomName of [...socket.rooms]) {
    const room = rooms[roomName];
    if (!room) continue;
    socket.leave(roomName);
    for (const player of Object.values(room.players)) {
      if (player.socketId !== socket.id) continue;
      if (roomName === nextRoomName) {
        delete room.players[player.id];
      } else {
        player.socketId = null;
        player.disconnected = true;
      }
    }
    io.to(roomName).emit('updateGameState', getGameStateForClient(room));
  }
}

// Any client can send any payload, and an uncaught error in a handler kills the
// process and every game on it. Handlers get their arguments as an array plus a
// callback that is always safe to call, and errors are logged and refused.
function onSafe(socket, event, handler) {
  socket.on(event, (...args) => {
    const callback = typeof args[args.length - 1] === 'function' ? args.pop() : () => {};
    try {
      handler(args, callback);
    } catch (error) {
      log('error', `[Socket: ${socket.id}] '${event}' failed:`, error);
      callback({ error: 'Invalid request.' });
    }
  });
}

function generateRoomCode() {
  let code;
  do {
    code = crypto.randomBytes(3).toString('hex').toUpperCase();
  } while (rooms[code]);
  return code;
}

function getGameStateForClient(room) {
  if (!room) return null;
  const playersForClient = {};
  for (const playerId in room.players) {
    const { socketId, ...playerWithoutSocketId } = room.players[playerId];
    playersForClient[playerId] = playerWithoutSocketId;
  }
  const { autoCallTimer, ...roomStateForClient } = room;
  roomStateForClient.players = playersForClient;
  return roomStateForClient;
}

io.on('connection', (socket) => {
  log('info', `User connected: ${socket.id}`);

  onSafe(socket, 'getHouseRoomState', () => {
    log('info', `[Socket: ${socket.id}] Requested house room state.`);
    socket.emit('updateHouseRoomState', getGameStateForClient(rooms['house']));
  });

  onSafe(socket, 'createRoom', ([{ config, ticket, playerConfig }], callback) => {
    if (!isValidConfig(config) || !isValidTicket(ticket)) {
      log('warn', `[Socket: ${socket.id}] Create room failed: invalid settings or ticket.`);
      return callback({ error: 'Invalid game settings or ticket.' });
    }
    const roomName = generateRoomCode();
    leaveCurrentRooms(socket, roomName);
    const newPlayerId = `${Date.now()}-${Math.random()}`;
    rooms[roomName] = {
      players: Object.create(null),
      board: Array(90).fill(false),
      numbersCalled: [],
      host: newPlayerId,
      prizes: {},
      gameStarted: false,
      config: {
        claims: config.claims,
        callingInterval: config.callingInterval,
        autoCalling: Boolean(config.autoCalling),
      },
      autoCallTimer: null,
    };
    rooms[roomName].players[newPlayerId] = {
      ticket: ticket,
      name: 'Host',
      id: newPlayerId,
      socketId: socket.id,
      score: 0,
      config: cleanPlayerConfig(playerConfig),
    };
    socket.join(roomName);
    callback({ success: true, roomName, playerId: newPlayerId });
    io.to(roomName).emit('updateGameState', getGameStateForClient(rooms[roomName]));
    log('info', `[Room: ${roomName}] Room created by host ${newPlayerId}.`, { config: rooms[roomName].config });
  });

  onSafe(socket, 'joinRoom', ([roomName, playerName, ticket, playerConfig], callback) => {
    const room = getRoom(roomName);
    if (!room) {
      log('warn', `[Socket: ${socket.id}] Join failed: Room ${roomName} does not exist.`);
      return callback({ error: 'Room does not exist' });
    }
    if (room.gameStarted) {
      log('warn', `[Socket: ${socket.id}] Join failed: Game in room ${roomName} has already started.`);
      return callback({ error: 'Game has already started' });
    }
    if (typeof playerName !== 'string' || !isValidTicket(ticket)) {
      log('warn', `[Socket: ${socket.id}] Join failed: invalid name or ticket for room ${roomName}.`);
      return callback({ error: 'Invalid name or ticket.' });
    }
    const wasHost = room.players[room.host]?.socketId === socket.id;
    leaveCurrentRooms(socket, roomName);
    const newPlayerId = `${Date.now()}-${Math.random()}`;
    if (wasHost) room.host = newPlayerId;
    room.players[newPlayerId] = {
      ticket: ticket,
      name: cleanName(playerName),
      id: newPlayerId,
      socketId: socket.id,
      score: 0,
      config: cleanPlayerConfig(playerConfig),
    };
    socket.join(roomName);
    callback({ success: true, roomName, playerId: newPlayerId, gameState: getGameStateForClient(room) });
    io.to(roomName).emit('updateGameState', getGameStateForClient(room));
    if (roomName === 'house') {
      io.emit('updateHouseRoomState', getGameStateForClient(room));
    }
    log('info', `[Room: ${roomName}] Player ${room.players[newPlayerId].name} (${newPlayerId}) joined.`);
  });

  onSafe(socket, 'updateCallingInterval', ([{ roomName, interval }]) => {
    const room = getRoom(roomName);
    if (!room || !isValidInterval(interval)) return;
    const player = Object.values(room.players).find(p => p.socketId === socket.id);
    if (player && room.host === player.id) {
      room.config.callingInterval = interval;
      if (room.config.autoCalling && room.gameStarted) {
        clearTimeout(room.autoCallTimer);
        startAutoCalling(roomName);
      }
      io.to(roomName).emit('updateGameState', getGameStateForClient(room));
      log('info', `[Room: ${roomName}] Calling interval updated to ${interval}ms by host.`);
    }
  });

  onSafe(socket, 'toggleAutoCalling', ([{ roomName, autoCalling }]) => {
    const room = getRoom(roomName);
    if (!room) return;
    const player = Object.values(room.players).find(p => p.socketId === socket.id);
    if (player && room.host === player.id) {
      room.config.autoCalling = Boolean(autoCalling);
      if (autoCalling && room.gameStarted) {
        startAutoCalling(roomName);
      } else {
        clearTimeout(room.autoCallTimer);
      }
      io.to(roomName).emit('updateGameState', getGameStateForClient(room));
      log('info', `[Room: ${roomName}] Auto-calling set to ${autoCalling} by host.`);
    }
  });

  onSafe(socket, 'manualCall', ([roomName]) => {
    const room = getRoom(roomName);
    if (!room) return;
    const player = Object.values(room.players).find(p => p.socketId === socket.id);
    if (player && room.host === player.id && !room.config.autoCalling) {
      drawNumber(roomName);
    }
  });

  onSafe(socket, 'startGame', ([roomName]) => {
    const room = getRoom(roomName);
    if (!room) {
      log('warn', `[Socket: ${socket.id}] Start game failed: Room ${roomName} not found.`);
      return;
    }
    const player = Object.values(room.players).find(p => p.socketId === socket.id);
    if (player && room.host === player.id) {
      room.gameStarted = true;
      io.to(roomName).emit('gameStarted');
      if (room.config.autoCalling) {
        startAutoCalling(roomName);
      }
      io.to(roomName).emit('updateGameState', getGameStateForClient(room));
      log('info', `[Room: ${roomName}] Game started by host.`);
    } else {
      log('warn', `[Socket: ${socket.id}] Unauthorized attempt to start game in room ${roomName}.`);
    }
  });

  onSafe(socket, 'claimPrize', ([roomName, prize, struckNumbers], callback) => {
    const room = getRoom(roomName);
    if (!room) {
      log('warn', `[Socket: ${socket.id}] Claim failed: Room ${roomName} not found.`);
      return callback({ error: 'Room not found.' });
    }
    const player = Object.values(room.players).find(p => p.socketId === socket.id);
    if (!player) {
      log('error', `[Socket: ${socket.id}] Claim failed: Player not found in room ${roomName}.`);
      return callback({ error: 'Invalid player.' });
    }

    if (!room.config.claims.includes(prize)) {
      log('warn', `[Room: ${roomName}] Player ${player.name} claim failed: Prize '${prize}' not enabled.`);
      return callback({ error: 'This prize is not enabled for this game.' });
    }

    if (room.prizes[prize]) {
      log('warn', `[Room: ${roomName}] Player ${player.name} claim failed: Prize '${prize}' already claimed.`);
      return callback({ error: 'Prize already claimed.' });
    }

    const ticket = player.ticket;
    if (!ticket) {
      log('warn', `[Room: ${roomName}] Player ${player.name} claim failed: no ticket.`);
      return callback({ error: 'You joined after this game started. Please join the next one.' });
    }
    // Only called numbers count, whatever the client says it has struck.
    const numbersToValidate = player.config.autoStrike
      ? room.numbersCalled
      : Array.isArray(struckNumbers) && room.numbersCalled.filter(num => struckNumbers.includes(num));

    if (!numbersToValidate) {
      log('error', `[Room: ${roomName}] Player ${player.name} claim failed: Invalid submission for '${prize}'.`);
      return callback({ error: 'Invalid claim submission.' });
    }

    let isValid = false;
    // ... (validation logic remains the same)
    switch (prize) {
        case 'Early Five':
          let count = 0;
          for (const row of ticket) {
            for (const num of row) {
              if (num && numbersToValidate.includes(num)) {
                count++;
              }
            }
          }
          isValid = count >= 5;
          break;
        case 'Top Row':
          isValid = ticket[0].filter(num => num && numbersToValidate.includes(num)).length === 5;
          break;
        case 'Middle Row':
          isValid = ticket[1].filter(num => num && numbersToValidate.includes(num)).length === 5;
          break;
        case 'Bottom Row':
          isValid = ticket[2].filter(num => num && numbersToValidate.includes(num)).length === 5;
          break;
        case 'All Corners':
          const firstRowNumbers = ticket[0].filter(n => n !== null);
          const lastRowNumbers = ticket[2].filter(n => n !== null);
          const corners = [
            firstRowNumbers[0],
            firstRowNumbers[firstRowNumbers.length - 1],
            lastRowNumbers[0],
            lastRowNumbers[lastRowNumbers.length - 1]
          ];
          isValid = corners.every(num => numbersToValidate.includes(num));
          break;
        case 'Full House':
          let totalNumbers = 0;
          for (const row of ticket) {
            for (const num of row) {
              if (num) {
                totalNumbers++;
              }
            }
          }
          let calledNumbersCount = 0;
          for (const row of ticket) {
            for (const num of row) {
              if (num && numbersToValidate.includes(num)) {
                calledNumbersCount++;
              }
            }
          }
          isValid = calledNumbersCount === totalNumbers;
          break;
      }

    if (isValid) {
      room.prizes[prize] = { player: player.name, score: PRIZE_SCORES[prize] };
      player.score += PRIZE_SCORES[prize];
      io.to(roomName).emit('prizeClaimed', { player: player.name, prize });
      io.to(roomName).emit('updateGameState', getGameStateForClient(room));
      callback({ success: true });
      log('info', `[Room: ${roomName}] Player ${player.name} successfully claimed '${prize}'.`);

      const allPrizesClaimed = room.config.claims.every(p => room.prizes[p] !== undefined);
      if (allPrizesClaimed && roomName === 'house') {
        endHouseGame();
      } else if (allPrizesClaimed) {
        log('info', `[Room: ${roomName}] All prizes claimed. Game over.`);
        io.to(roomName).emit('gameOver');
        if (room.autoCallTimer) {
          clearTimeout(room.autoCallTimer);
        }
        setTimeout(() => {
          delete rooms[roomName];
          log('info', `[Room: ${roomName}] Room closed and deleted.`);
        }, 5000);
      }
    } else {
      log('warn', `[Room: ${roomName}] Player ${player.name} failed claim for '${prize}'.`);
      callback({ error: 'Claim is not valid.' });
    }
  });

  onSafe(socket, 'requestTickets', (args, callback) => {
    try {
      const tickets = Array.from({ length: 5 }, () => generateTicket());
      log('info', `[Socket: ${socket.id}] Generated 5 tickets.`);
      callback({ tickets });
    } catch (error) {
      log('error', 'Error generating tickets:', error);
      callback({ error: 'Failed to generate tickets.' });
    }
  });

  onSafe(socket, 'reconnectPlayer', ([data], callback) => {
    const { roomName } = data;
    let { playerId } = data;
    const playerName = cleanName(data.playerName);
    const room = getRoom(roomName);
    if (!room || typeof playerId !== 'string' || (roomName !== 'house' && !room.players[playerId])) {
      log('warn', `[Socket: ${socket.id}] Reconnect failed for player ${playerId} in room ${roomName}.`);
      return callback({ error: 'Could not reconnect.' });
    }

    if (roomName === 'house' && !room.players[playerId]) {
        // The house room was reset while they were away. Seat them in the next game,
        // or let them watch without a ticket if this one is already running.
        // The website can send this twice, so reuse the seat this socket already has.
        const seated = Object.values(room.players).find(p => p.socketId === socket.id);
        const newPlayerId = seated ? seated.id : `${Date.now()}-${Math.random()}`;
        playerId = newPlayerId;
        room.players[newPlayerId] = seated || {
            ticket: room.gameStarted ? null : generateTicket(),
            name: playerName || 'Player',
            id: newPlayerId,
            socketId: socket.id,
            score: 0,
            config: { autoStrike: false, autoClaim: false },
        };
        log('info', `[Room: house] New player ${newPlayerId} added on reconnect.`);
    }

    const player = room.players[playerId];
    player.socketId = socket.id;
    player.disconnected = false;
    player.name = playerName || player.name;

    socket.join(roomName);
    callback({ success: true, playerId: player.id, gameState: getGameStateForClient(room) });
    io.to(roomName).emit('updateGameState', getGameStateForClient(room));
    log('info', `[Room: ${roomName}] Player ${player.name} reconnected with socket ${socket.id}.`);
  });

  onSafe(socket, 'disconnect', () => {
    log('info', `User disconnected: ${socket.id}`);
    for (const roomName in rooms) {
      const room = rooms[roomName];
      if (!room) continue;
      const player = Object.values(room.players).find(p => p.socketId === socket.id);
      if (player) {
        player.disconnected = true;
        io.to(roomName).emit('updateGameState', getGameStateForClient(room));
        if (roomName === 'house') {
          io.emit('updateHouseRoomState', getGameStateForClient(room));
        }
        log('info', `[Room: ${roomName}] Player ${player.name} marked as disconnected.`);
        break;
      }
    }
  });
});

function startAutoCalling(roomName) {
  const room = rooms[roomName];
  if (!room) return;
  if (room.autoCallTimer) {
    clearTimeout(room.autoCallTimer);
  }
  room.autoCallTimer = setTimeout(safely(`[Room: ${roomName}] Auto-calling`, () => {
    if (rooms[roomName] !== room || !room.config.autoCalling) return;
    drawNumber(roomName);
    if (room.numbersCalled.length < 90) {
      startAutoCalling(roomName);
    } else if (roomName === 'house') {
      room.autoCallTimer = setTimeout(safely('House game end', endHouseGame), HOUSE_CLAIM_GRACE_MS);
    }
  }), room.config.callingInterval);
}

function drawNumber(roomName) {
  const room = rooms[roomName];
  if (!room) return;

  const remainingNumbers = [];
  for (let i = 1; i <= 90; i++) {
    if (!room.numbersCalled.includes(i)) {
      remainingNumbers.push(i);
    }
  }

  if (remainingNumbers.length > 0) {
    const number = remainingNumbers[Math.floor(Math.random() * remainingNumbers.length)];
    room.numbersCalled.push(number);
    room.board[number - 1] = true;
    io.to(roomName).emit('newNumber', number);
    io.to(roomName).emit('updateGameState', getGameStateForClient(room));
    // Optional: log every number draw. Can be noisy.
    // log('debug', `[Room: ${roomName}] Called number ${number}.`);
  }
}

function generateTicket() {
  const ticket = [];
  const columns = [[], [], [], [], [], [], [], [], []];
  for (let i = 1; i <= 90; i++) {
    const col = Math.floor((i - 1) / 10);
    columns[col].push(i);
  }
  for (let i = 0; i < 3; i++) {
    ticket.push(Array(9).fill(null));
  }
  for (let row = 0; row < 3; row++) {
    for (let i = 0; i < 5; i++) {
      let col;
      do {
        col = Math.floor(Math.random() * 9);
      } while (ticket[row][col] !== null);
      const availableNumbers = columns[col];
      let num;
      do {
        num = availableNumbers[Math.floor(Math.random() * availableNumbers.length)];
      } while (isNumberInTicket(ticket, num));
      ticket[row][col] = num;
    }
  }
  return ticket;
}

function isNumberInTicket(ticket, num) {
  for (const row of ticket) {
    if (row.includes(num)) {
      return true;
    }
  }
  return false;
}

const PORT = process.env.PORT || 8080;
server.listen(PORT, () => {
  log('info', `Server started and listening on *:${PORT}`);
});
