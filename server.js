import "dotenv/config";
import express from "express";
import cors from "cors";
import http from "http";
import { Server } from "socket.io";
import { ALLOWED_ORIGINS, MAX_SOCKET_CONNECTIONS, PORT } from "./src/config/constants.js";
import { generalLimiter, sendMessageLimiter, sendImageLimiter, authLimiter } from "./src/middleware/rateLimiter.js";
import { requireServiceSecret, verifySocketToken } from "./src/middleware/serviceAuth.js";
import * as whatsappController from "./src/controllers/whatsapp.controller.js";
import whatsappService from "./src/services/whatsapp.service.js";
import logger from "./src/services/logger.service.js";

// Errores no controlados: se registran para que no queden silenciados.
process.on("unhandledRejection", (reason) => {
  logger.error("Unhandled promise rejection", {
    error: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined,
  });
});

process.on("uncaughtException", (error) => {
  logger.error("Excepción no capturada", {
    error: error.message,
    stack: error.stack,
  });
});

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: ALLOWED_ORIGINS },
});

console.log("SOCKET.IO CORS:", ALLOWED_ORIGINS);

let activeSocketConnections = 0;

app.set("trust proxy", 1);
app.use(cors({ origin: ALLOWED_ORIGINS }));
// Un documento de 50 MiB ocupa cerca de 67 MiB al codificarse como Base64.
// Solo la ruta multimedia acepta ese cuerpo; el resto conserva el límite normal.
app.use((req, res, next) => {
  const limit = req.path === "/api/whatsapp/send-media" ? "75mb" : "15mb";
  express.json({ limit })(req, res, next);
});

io.use((socket, next) =>
  verifySocketToken(socket.handshake.auth?.token)
    ? next()
    : next(new Error("unauthorized"))
);

/********************* ENDPOINTS *********************/

app.get("/", (req, res) => {
  res.send("Servicio de WhatsApp funcionando");
});

app.use("/api/whatsapp", authLimiter, requireServiceSecret); 

// para ver el estado de la conexion y el QR
app.get("/api/whatsapp/status", whatsappController.getStatus);

// se solicita un nuevo QR
app.post(
  "/api/whatsapp/request-qr",
  generalLimiter,
  whatsappController.requestQR,
);

// se reinicia la sesion de whatsapp
app.post(
  "/api/whatsapp/reset",
  generalLimiter,
  whatsappController.resetSession,
);

// ruta dedicada para campañas desde Laravel
app.post(
  "/api/whatsapp/send-campaign",
  sendImageLimiter,
  whatsappController.sendCampaign,
);

// ENVÍO GENÉRICO DE MENSAJES (para CRM)
app.post(
  "/api/whatsapp/send-message",
  sendMessageLimiter,
  whatsappController.sendMessage,
);

// ENVÍO DE ARCHIVOS MULTIMEDIA (imagen, audio, video, documento)
app.post(
  "/api/whatsapp/send-media",
  sendImageLimiter,
  whatsappController.sendMedia,
);

// CONFIGURAR WEBHOOK PARA MENSAJES ENTRANTES
app.post(
  "/api/whatsapp/webhook",
  generalLimiter,
  whatsappController.setupWebhook,
);

// OBTENER MENSAJES RECIBIDOS
app.get(
  "/api/whatsapp/received-messages",
  whatsappController.getReceivedMessages,
);

/********************* SOCKET.IO *********************/

// Socket.io para actualizaciones en tiempo real
io.on("connection", (socket) => {
  console.log("SOCKET.IO CLIENTE CONECTADO:", {
    socketId: socket.id,
    origin: socket.handshake.headers.origin,
    transport: socket.conn.transport.name,
  });
  if (activeSocketConnections >= MAX_SOCKET_CONNECTIONS) {
    socket.emit("error", {
      message: "Servidor con demasiadas conexiones, intenta más tarde",
    });
    socket.disconnect(true);
    return;
  }

  activeSocketConnections++;

  try {
    // Enviar estado actual inmediatamente
    const status = whatsappService.getStatus();
    socket.emit("qr-update", status);
  } catch (error) {
    logger.error("Error al enviar estado inicial al socket", {
      error: error.message,
      socketId: socket.id,
    });
  }

  socket.on("disconnect", (reason) => {
    console.log("SOCKET.IO CLIENTE DESCONECTADO:", {
      socketId: socket.id,
      reason,
    });

    logger.info("Cliente de socket desconectado", {
      socketId: socket.id,
      reason,
    });

    activeSocketConnections--;
  });

  socket.on("error", (error) => {
    logger.error("Error en socket", {
      error: error.message,
      socketId: socket.id,
    });
  });

  // CRM puede suscribirse a mensajes entrantes
  socket.on("subscribe-messages", () => {
    logger.info("Cliente suscrito a mensajes entrantes", {
      socketId: socket.id,
    });
  });
});

// se vincula Socket.IO al servicio de WhatsApp
whatsappService.setEventEmitter(io);

// error global del servidor
server.on("error", (error) => {
  logger.error("Error en el servidor HTTP", { error: error.message });
});

// Apagado ordenado: Swarm/Dokploy envía SIGTERM y espera ~10s antes de SIGKILL.
// Sin listeners propios, Node como PID 1 ignora SIGTERM, el contenedor muere
// con 137 y el socket viejo convive unos segundos con el nuevo usando el mismo
// auth_info (Bad MAC / MessageCounterError / 440).
let isShuttingDown = false;

function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info("Cerrando servicio de WhatsApp", { signal });

  try {
    // end() cierra la conexión SIN logout: la sesión queda vinculada.
    whatsappService.closeSocket();
  } catch (error) {
    logger.warn("Error al cerrar el socket de WhatsApp al apagar", {
      error: error.message,
    });
  }

  io.close(async () => {
    await whatsappService.waitForOutgoingN8n();
    process.exit(0);
  });

  // Red de seguridad por si queda alguna conexión abierta.
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// Iniciar servidor
server.listen(PORT, () => {
  logger.info(`Servicio de WhatsApp iniciado en el puerto: ${PORT}`);
  whatsappService.initialize().catch((error) => {
    logger.error("Error al inicializar WhatsApp", { error: error.message });
  });
});
