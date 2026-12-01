#!/usr/bin/env node

import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { io } from "socket.io-client";

const DATABASE_URL = process.env.LT_DATABASE_URL || "postgresql://postgres:loadtest@127.0.0.1:55432/loadtest";
const REDIS_PORT = process.env.LT_REDIS_PORT || "56379";
const JWT_SECRET = "loadtest-only-secret-not-used-anywhere-else";
const BUCKETS = 120_000; // 1 ms each

const now = () => performance.timeOrigin + performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const next = (child, type) =>
  new Promise((resolve, reject) => {
    child.on("message", (m) => m.type === type && resolve(m));
    child.once("exit", (code) => reject(new Error(`Worker exited with code ${code}`)));
  });

const tally = (seen) => seen.reduce(
  (acc, n) => ({ missing: acc.missing + (n === 0), duplicates: acc.duplicates + Math.max(n - 1, 0) }),
  { missing: 0, duplicates: 0 },
);

async function runWorker() {
  const [{ clients, total, rate, senders, instances, basePort }] = await once(process, "message");
  const histogram = new Uint32Array(BUCKETS);
  const stats = { received: 0, crossInstance: 0, sent: 0, acked: 0, errors: 0, disconnects: 0, joinRetries: 0, lastReceiveAt: 0 };
  const sockets = [];

  const connect = ({ index, token, roomId, workspaceId }) =>
    new Promise((resolve, reject) => {
      const socket = io(`http://127.0.0.1:${basePort + (index % instances)}/chat`, {
        auth: { token },
        transports: ["websocket"],
        reconnection: false,
      });
      const entry = { index, socket, seen: new Uint8Array(total) };
      sockets.push(entry);
      const join = () => socket.emit("join_room", { roomId, workspaceId });
      let retry;
      socket.on("connect", () => {
        join();
        retry = setInterval(() => {
          stats.joinRetries++;
          join();
        }, 2000); // 2 seconds
      });
      socket.once("joined_room", () => {
        clearInterval(retry);
        resolve();
      });
      socket.on("connect_error", reject);
      socket.on("new_message", ({ client_id }) => {
        const received = now();
        const [seq, sentAt] = client_id.split(":").map(Number);
        entry.seen[seq]++;
        stats.received++;
        stats.lastReceiveAt = received;
        if ((seq % senders) % instances !== index % instances) stats.crossInstance++;
        histogram[Math.min(Math.max(Math.round(received - sentAt), 0), BUCKETS - 1)]++;
      });
      socket.on("message_ack", () => stats.acked++);
      socket.on("error", () => stats.errors++);
      socket.on("message_error", () => stats.errors++);
      socket.on("message_failed", () => stats.errors++);
      socket.on("disconnect", () => stats.disconnects++);
    });

  for (let i = 0; i < clients.length; i += 20) {
    await Promise.all(clients.slice(i, i + 20).map(connect));
  }
  process.send({ type: "ready" });

  const [{ startAt }] = await once(process, "message");
  const bySender = new Map(sockets.filter((s) => s.index < senders).map((s) => [s.index, s.socket]));
  for (let seq = 0; seq < total; seq++) {
    const socket = bySender.get(seq % senders);
    if (!socket) continue;
    const wait = startAt + (seq * 1000) / rate - now();
    if (wait > 0) await sleep(wait);
    socket.emit("send_message", { client_id: `${seq}:${now()}`, content: `loadtest ${seq}` });
    stats.sent++;
  }
  process.send({ type: "sent" });

  await once(process, "message");
  const loss = sockets.reduce((acc, { seen }) => {
    const t = tally(seen);
    return { missing: acc.missing + t.missing, duplicates: acc.duplicates + t.duplicates };
  }, { missing: 0, duplicates: 0 });
  process.send({ type: "result", ...stats, ...loss, histogram: Array.from(histogram) }, () => process.exit(0));
}

async function seed(prisma, clientCount) {
  const run = randomUUID().slice(0, 8);
  const workspace = await prisma.workspace.create({
    data: { name: "Load test", slug: `lt-${run}`, workspaceKey: `LT${run}` },
  });
  const room = await prisma.chatRoom.create({ data: { workspace_id: workspace.id, name: "load" } });
  const users = Array.from({ length: clientCount }, (_, i) => ({
    id: randomUUID(),
    email: `lt-${run}-${i}@example.test`,
    username: `lt-${run}-${i}`,
    firstname: "Load",
    lastname: `User${i}`,
    birthdate: new Date("2000-01-01"),
    password_hash: "unused",
  }));
  const sessions = users.map((u) => {
    const id = randomUUID();
    return { id, user_id: u.id, family_id: id, refresh_token_hash: "unused", expires_at: new Date(Date.now() + 3_600_000) };
  });
  await prisma.user.createMany({ data: users });
  await prisma.session.createMany({ data: sessions });
  await prisma.workspaceMember.createMany({ data: users.map((u) => ({ workspace_id: workspace.id, user_id: u.id })) });

  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const sign = (payload) => {
    const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}`;
    return `${body}.${createHmac("sha256", JWT_SECRET).update(body).digest("base64url")}`;
  };
  const exp = Math.floor(Date.now() / 1000) + 3600;
  return users.map((u, index) => ({
    index,
    roomId: room.id,
    workspaceId: workspace.id,
    token: sign({ jti: sessions[index].id, sub: u.id, rver: 1, exp }),
  }));
}

async function startInstances(count, basePort) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const processes = Array.from({ length: count }, (_, i) => {
    const log = createWriteStream(path.join(os.tmpdir(), `crwsync-loadtest-${basePort + i}.log`));
    const child = spawn(process.execPath, ["dist/main"], {
      cwd: root,
      env: {
        ...process.env,
        NODE_ENV: "production",
        LOG_LEVEL: "warn",
        PORT: String(basePort + i),
        DATABASE_URL,
        REDIS_HOST: "127.0.0.1",
        REDIS_PORT,
        REDIS_PASS: "",
        REDIS_KEY_PREFIX: "loadtest:",
        PRISMA_LOG_QUERY: "false",
        JWT_ACCESS_TOKEN_SECRET: JWT_SECRET,
        CORS_ORIGIN: "http://localhost:3001",
        MAIL_HOST: "127.0.0.1",
        SENTRY_DSN: "",
        AI_ENABLED: "false",
      },
    });
    child.stdout.pipe(log);
    child.stderr.pipe(log);
    return child;
  });

  for (let i = 0; i < count; i++) {
    const deadline = Date.now() + 60_000; // 60 seconds
    while (!(await fetch(`http://127.0.0.1:${basePort + i}/socket.io/?EIO=4&transport=polling`).then((r) => r.ok, () => false))) {
      if (Date.now() > deadline || processes[i].exitCode !== null) {
        processes.forEach((p) => p.kill());
        throw new Error(`Instance on port ${basePort + i} did not start, see ${os.tmpdir()}`);
      }
      await sleep(250);
    }
  }
  return processes;
}

async function main() {
  assert.deepEqual(tally(new Uint8Array([1, 0, 3, 1])), { missing: 1, duplicates: 2 });

  const { values } = parseArgs({
    options: {
      instances: { type: "string", default: "6" },
      clients: { type: "string", default: "1200" },
      rate: { type: "string", default: "10" },
      duration: { type: "string", default: "60" },
      workers: { type: "string", default: "4" },
      "base-port": { type: "string", default: "8101" },
    },
  });
  const [instances, clientCount, rate, duration, workerCount, basePort] =
    ["instances", "clients", "rate", "duration", "workers", "base-port"].map((key) => Number(values[key]));
  const total = rate * duration;
  const senders = Math.min(clientCount, rate * 3);
  assert(senders >= rate * 2, "Need at least 2 clients per message/s to stay under the 1 message/s per user limit");

  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DATABASE_URL }) });
  const clients = await seed(prisma, clientCount);
  const servers = await startInstances(instances, basePort);
  const workers = [];

  try {
    const perWorker = Math.ceil(clientCount / workerCount);
    for (let w = 0; w < workerCount; w++) {
      const worker = fork(fileURLToPath(import.meta.url), ["--worker"]);
      workers.push(worker);
      worker.send({ clients: clients.slice(w * perWorker, (w + 1) * perWorker), total, rate, senders, instances, basePort });
    }
    await Promise.all(workers.map((w) => next(w, "ready")));
    console.log(`${clientCount} clients joined across ${instances} instances. Sending ${rate} msg/s for ${duration}s...`);

    const startAt = now() + 2000; // 2 seconds
    const sent = Promise.all(workers.map((w) => next(w, "sent")));
    workers.forEach((w) => w.send({ startAt }));
    await sent;
    await sleep(20_000); // 20 seconds to drain

    const done = Promise.all(workers.map((w) => next(w, "result")));
    workers.forEach((w) => w.send({}));
    const results = await done;

    const sum = (key) => results.reduce((acc, r) => acc + r[key], 0);
    const histogram = results[0].histogram.map((_, ms) => results.reduce((acc, r) => acc + r.histogram[ms], 0));
    const received = sum("received");
    const percentile = (p) => {
      let seen = 0;
      return histogram.findIndex((n) => (seen += n) >= (received * p) / 100);
    };
    const elapsed = (Math.max(...results.map((r) => r.lastReceiveAt)) - startAt) / 1000;
    const persisted = await prisma.chatMessage.count({ where: { room_id: clients[0].roomId } });

    console.log(JSON.stringify({
      hardware: `${os.cpus()[0].model.trim()}, ${os.cpus().length} threads, ${(os.totalmem() / 2 ** 30).toFixed(1)} GB, ${os.type()} ${os.release()}, Node ${process.version}`,
      instances,
      clients: clientCount,
      messagesPerSecond: rate,
      durationSeconds: duration,
      messagesSent: sum("sent"),
      messagesAcked: sum("acked"),
      messagesPersisted: persisted,
      expectedDeliveries: total * clientCount,
      receivedDeliveries: received,
      missing: sum("missing"),
      duplicates: sum("duplicates"),
      errors: sum("errors"),
      disconnects: sum("disconnects"),
      joinRetries: sum("joinRetries"),
      crossInstanceShare: Number((sum("crossInstance") / received).toFixed(3)),
      deliveriesPerSecond: Math.round(received / elapsed),
      latencyMs: { p50: percentile(50), p95: percentile(95), p99: percentile(99), max: percentile(100) },
    }, null, 2));
  } finally {
    workers.forEach((w) => w.kill());
    servers.forEach((s) => s.kill());
    await prisma.$disconnect();
  }
}

(process.argv.includes("--worker") ? runWorker() : main()).catch((error) => {
  console.error(error);
  process.exit(1);
});
