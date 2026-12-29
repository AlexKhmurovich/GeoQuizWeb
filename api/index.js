import express from "express";
import { createServer } from "http";
import { Server } from "socket.io";
import { readFileSync } from "fs";

const app = express();
const server = createServer(app);
const io = new Server(server, {
   cors: {
      origin: [/\.vercel\.app$/, /localhost/, /geoquiz\.pro$/],
      methods: ["GET", "POST"],
      credentials: true,
   },
});

const CountryData = JSON.parse(
   readFileSync(new URL("../src/CountryData.json", import.meta.url), "utf8")
);

const ANSWER_TIME_MS = 5000; // Time left once the first player answers
const RESULTS_TIME_MS = 3500; // Time to read the results

// Queue of players waiting for a match
const waitingPlayers = [];

// Active game sessions
const gameSessions = new Map();

function getNextCountryIndex(session) {
   if (session.usedCountries.length >= CountryData.length - 10) {
      session.usedCountries = session.usedCountries.slice(-5);
   }

   let newIndex;
   do {
      newIndex = Math.floor(Math.random() * CountryData.length);
   } while (session.usedCountries.includes(newIndex));

   session.usedCountries.push(newIndex);
   return newIndex;
}

function checkAnswer(mode, country, answer) {
   const text = String(answer ?? "").trim();
   if (mode === "Capitals") return country.capital.includes(text.toUpperCase());
   if (mode === "Domains") {
      return country.domain === text.replace(".", "").toLowerCase();
   }
   return country.name.includes(text.toUpperCase());
}

function correctAnswerFor(mode, country) {
   if (mode === "Capitals") return country.capital[0];
   if (mode === "Domains") return "." + country.domain;
   return country.name[0];
}

function createGameSession(players, mode) {
   const session = {
      id: players.map((player) => player.id).join("-"),
      players: players.map((player) => player.id),
      scores: Object.fromEntries(players.map((player) => [player.id, 0])),
      mode,
      usedCountries: [],
      answers: new Map(),
      evaluating: false,
      timer: null,
   };
   session.currentCountryIndex = getNextCountryIndex(session);
   gameSessions.set(session.id, session);

   players.forEach((player) => {
      player.data.sessionId = session.id;
      player.data.currentInput = "";
   });
   return session;
}

function submitAnswer(session, playerId, answer) {
   if (session.evaluating || session.answers.has(playerId)) return;
   session.answers.set(playerId, answer);

   if (session.answers.size === session.players.length) {
      finishRound(session);
      return;
   }

   // First answer: give the other player a few more seconds, then use
   // whatever they have typed
   session.players.forEach((id) => io.to(id).emit("timerStarted"));
   session.timer = setTimeout(() => {
      session.players.forEach((id) => {
         if (!session.answers.has(id)) {
            const input = io.sockets.sockets.get(id)?.data.currentInput;
            session.answers.set(id, input ?? "");
         }
      });
      finishRound(session);
   }, ANSWER_TIME_MS);
}

function finishRound(session) {
   clearTimeout(session.timer);
   session.evaluating = true;

   const country = CountryData[session.currentCountryIndex];
   const results = {};
   session.players.forEach((id) => {
      const answer = session.answers.get(id);
      const isCorrect = checkAnswer(session.mode, country, answer);
      results[id] = { isCorrect, answer };
      if (isCorrect) session.scores[id]++;
   });

   session.players.forEach((id) => {
      io.to(id).emit("roundComplete", {
         results,
         scores: session.scores,
         correctAnswer: correctAnswerFor(session.mode, country),
      });
   });

   session.timer = setTimeout(() => startNextRound(session), RESULTS_TIME_MS);
}

function startNextRound(session) {
   session.answers.clear();
   session.evaluating = false;
   session.currentCountryIndex = getNextCountryIndex(session);

   session.players.forEach((id) => {
      const player = io.sockets.sockets.get(id);
      if (player) player.data.currentInput = "";
      io.to(id).emit("newQuestion", {
         country: CountryData[session.currentCountryIndex],
         mode: session.mode,
      });
   });
}

function leaveQueue(socketId) {
   const index = waitingPlayers.findIndex((player) => player.id === socketId);
   if (index !== -1) waitingPlayers.splice(index, 1);
}

io.on("connection", (socket) => {
   socket.on("lookForOpponent", (playerInfo) => {
      const { name, mode = "Flags" } = playerInfo ?? {};
      if (gameSessions.has(socket.data.sessionId)) return;
      leaveQueue(socket.id);

      const index = waitingPlayers.findIndex((player) => player.mode === mode);
      if (index === -1) {
         waitingPlayers.push({ id: socket.id, name, mode });
         socket.emit("waiting");
         return;
      }

      const [waiting] = waitingPlayers.splice(index, 1);
      const opponent = io.sockets.sockets.get(waiting.id);
      const session = createGameSession([socket, opponent], mode);
      const match = {
         country: CountryData[session.currentCountryIndex],
         mode,
         sessionId: session.id,
      };

      socket.emit("opponentFound", { ...match, name: waiting.name });
      opponent.emit("opponentFound", { ...match, name });
   });

   socket.on("inputChange", (currentInput) => {
      socket.data.currentInput = currentInput;
   });

   socket.on("playerAnswered", (answer) => {
      const session = gameSessions.get(socket.data.sessionId);
      if (session) submitAnswer(session, socket.id, answer);
   });

   socket.on("disconnect", () => {
      leaveQueue(socket.id);

      const session = gameSessions.get(socket.data.sessionId);
      if (!session) return;

      clearTimeout(session.timer);
      gameSessions.delete(session.id);
      session.players
         .filter((id) => id !== socket.id)
         .forEach((id) => io.to(id).emit("opponentDisconnected"));
   });
});

// Vercel imports the server; anywhere else it listens on its own port
if (!process.env.VERCEL) {
   const port = process.env.PORT || 3000;
   server.listen(port, () => console.log(`Server running on port ${port}`));
}

export default server;
