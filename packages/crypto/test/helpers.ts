import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { inMemoryStore } from "@open-e2ee/signal-protocol-sdk/local/store/memory";
import type { AuthResponse } from "@cipherchat/shared";
import {
  createCipherChat,
  type CipherChat,
  type CipherChatProblem,
  type ReceivedMessage
} from "../src/index.js";

const serverDir = fileURLToPath(new URL("../../../apps/server", import.meta.url));

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.listen(0, () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
    probe.on("error", reject);
  });
}

export interface TestServer {
  url: string;
  logs: string[];
  stop(): Promise<void>;
  // Restarts on the same port, keeping the database.
  restart(): Promise<void>;
}

// Runs apps/server as its own process against the dev Postgres. Needs the
// database container up. Users are prefixed t_ so they are easy to purge.
export async function startServer(extraEnv: Record<string, string> = {}): Promise<TestServer> {
  const port = await freePort();
  const logs: string[] = [];
  let child: ChildProcess | undefined;

  const launch = () =>
    new Promise<void>((resolve, reject) => {
      child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
        cwd: serverDir,
        env: { ...process.env, AUTH_RATE_LIMIT: "100000", ...extraEnv, PORT: String(port) }
      });
      const timer = setTimeout(() => reject(new Error(`server did not start:\n${logs.join("")}`)), 20_000);
      const onData = (data: Buffer) => {
        const text = data.toString();
        logs.push(text);
        if (text.includes("running on port")) {
          clearTimeout(timer);
          resolve();
        }
      };
      child.stdout?.on("data", onData);
      child.stderr?.on("data", (data: Buffer) => logs.push(data.toString()));
      child.on("exit", (code) => {
        if (code && code !== 143) reject(new Error(`server exited ${code}:\n${logs.join("")}`));
      });
    });

  const kill = () =>
    new Promise<void>((resolve) => {
      if (!child || child.exitCode !== null) return resolve();
      child.once("exit", () => resolve());
      child.kill("SIGTERM");
    });

  await launch();
  return {
    url: `http://localhost:${port}`,
    logs,
    stop: kill,
    async restart() {
      await kill();
      await launch();
    }
  };
}

let counter = 0;
export const uniqueName = (prefix: string) =>
  `t_${prefix}${Date.now().toString(36).slice(-4)}${(counter += 1)}${Math.random().toString(36).slice(2, 4)}`;

export async function api<T = unknown>(
  url: string,
  path: string,
  options: { method?: string; token?: string; body?: unknown; raw?: string } = {}
): Promise<{ status: number; body: T }> {
  const response = await fetch(`${url}${path}`, {
    method: options.method ?? (options.body !== undefined || options.raw ? "POST" : "GET"),
    headers: {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.body !== undefined || options.raw ? { "content-type": "application/json" } : {})
    },
    ...(options.raw !== undefined
      ? { body: options.raw }
      : options.body !== undefined
        ? { body: JSON.stringify(options.body) }
        : {})
  });
  return { status: response.status, body: (await response.json().catch(() => undefined)) as T };
}

export async function register(url: string, prefix = "u"): Promise<AuthResponse> {
  const { status, body } = await api<AuthResponse>(url, "/api/auth/register", {
    body: { username: uniqueName(prefix), password: "test-password-1" }
  });
  if (status !== 201) throw new Error(`register failed: ${status}`);
  return body;
}

export interface Inbox {
  messages: ReceivedMessage[];
  texts(): string[];
  // Texts with SDK redeliveries (same message id) collapsed, as an app must.
  uniqueTexts(): string[];
  uniqueMessages(): ReceivedMessage[];
  next(count: number, timeoutMs?: number): Promise<ReceivedMessage>;
  settle(ms?: number): Promise<void>;
}

export function inbox(): Inbox & { push(m: ReceivedMessage): void } {
  const messages: ReceivedMessage[] = [];
  const waiters: (() => void)[] = [];
  return {
    messages,
    // The SDK delivers at least once (a message received just before a stop is
    // replayed), so ordering/count checks work on unique message ids.
    texts: () => [...new Map(messages.map((m) => [m.id, m.text])).values()],
    uniqueTexts: () => [...new Map(messages.map((m) => [m.id, m.text])).values()],
    uniqueMessages: () => [...new Map(messages.map((m) => [m.id, m])).values()],
    push(message) {
      messages.push(message);
      for (const wake of waiters.splice(0)) wake();
    },
    async next(count, timeoutMs = 20_000) {
      const deadline = Date.now() + timeoutMs;
      while (this.uniqueMessages().length < count) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`timed out waiting for message #${count}; have ${JSON.stringify(this.texts())}`);
        }
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
          setTimeout(resolve, remaining);
        });
      }
      return this.uniqueMessages()[count - 1]!;
    },
    // Waits for quiet, so a test can assert that nothing extra arrived.
    settle: (ms = 1500) => new Promise((resolve) => setTimeout(resolve, ms))
  };
}

export interface Peer {
  auth: AuthResponse;
  id: string;
  chat: CipherChat;
  inbox: ReturnType<typeof inbox>;
  storage: ReturnType<typeof inMemoryStore>;
}

const opened = new Set<CipherChat>();

// Stops every client a test opened, including ones left running by a failure.
export async function closeAll(): Promise<void> {
  await Promise.all([...opened].map((chat) => chat.stop().catch(() => undefined)));
  opened.clear();
}

export async function open(
  url: string,
  auth: AuthResponse,
  existing?: { storage?: ReturnType<typeof inMemoryStore>; inbox?: ReturnType<typeof inbox>; deviceId?: number; onProblem?: (p: CipherChatProblem) => void }
): Promise<Peer> {
  const storage = existing?.storage ?? inMemoryStore();
  const box = existing?.inbox ?? inbox();
  const chat = await createCipherChat({
    serverUrl: url,
    userId: auth.user.id,
    getToken: () => auth.token,
    storage,
    ...(existing?.deviceId === undefined ? {} : { deviceId: existing.deviceId }),
    ...(existing?.onProblem ? { onProblem: existing.onProblem } : {}),
    onMessage: (message) => box.push(message)
  });
  opened.add(chat);
  return { auth, id: auth.user.id, chat, inbox: box, storage };
}

export async function pair(url: string) {
  const [a, b] = await Promise.all([register(url, "a"), register(url, "b")]);
  const [alice, bob] = await Promise.all([open(url, a), open(url, b)]);
  return { alice, bob };
}
