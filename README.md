# CipherChat

End-to-end encrypted one-to-one chat. Messages are encrypted in the browser with
the [open-e2ee Signal Protocol SDK](https://www.npmjs.com/package/@open-e2ee/signal-protocol-sdk)
(PQXDH key agreement, Double Ratchet with the ML-KEM Braid). The server stores
accounts, public keys and ciphertext only; it never sees message text or private keys.

## Layout

| Path | What it is |
|---|---|
| `apps/web` | React + Vite chat UI (login, conversations, unread badges, key-change warnings) |
| `apps/server` | Express + Socket.IO + Postgres: JWT auth, prekey directory, encrypted mailbox |
| `packages/crypto` | Browser/Node client: `CipherChatRelay` (the SDK's relay interface over HTTP + Socket.IO) and `createCipherChat()` |
| `packages/shared` | Wire types shared by server and client |

## Run it

Needs Node 22+, Docker.

```bash
cp .env.example .env          # set POSTGRES_PASSWORD and JWT_SECRET (openssl rand -base64 48)
docker compose up -d          # Postgres on 127.0.0.1:5433
npm install
npm run build:packages        # shared + crypto must be built before the apps
npm run dev:server            # API + sockets on :3000
npm run dev:web               # https://localhost:5173
```

Open the site, register, then message another username. Each browser profile
holds **one account's keys**, so to try two users use two profiles (or
`https://localhost:5173` and `https://127.0.0.1:5173`).

### From other devices on the network

`npm run dev:web` serves HTTPS on all interfaces with a self-signed certificate
(browsers only provide Web Crypto, which the key store needs, on HTTPS or
localhost) and proxies `/api` and `/socket.io` to the backend. Other devices open
`https://<this-machine-ip>:5173` and accept the certificate warning once. Some
networks (guest Wi-Fi, campus/office networks) block device-to-device traffic;
there it will not work.

## Tests

```bash
npm test                      # 30 protocol/API tests (needs Postgres up)
npm run test:e2e --workspace=web   # 14 real-Chrome UI tests (needs Chrome; CHROME_PATH to override)
npm run e2e                   # quick two-client smoke test against a running server
```

Both suites start their own server (and Vite) on spare ports.

## How it works

1. Sign up: password is hashed with scrypt; the server issues a 7-day JWT.
2. First load on a device: the browser generates an identity key and prekeys
   (post-quantum included) in IndexedDB and uploads the **public** halves.
3. First message to someone: the sender fetches their prekey bundle (the server
   hands out each one-time key once), runs PQXDH, and sends ciphertext.
4. The server queues ciphertext until the recipient's device acknowledges it,
   then deletes it. Decrypted history exists only in the recipient's browser.
5. If a contact's identity key changes (they reinstalled), sending and receiving
   are blocked until you choose **Trust new keys**.

## Known limitations

- One device per account; the SDK's device-linking flow is not wired up.
- Decrypted history is stored in the browser's `localStorage` in plaintext, and the
  key store's encryption key sits in the same origin. Script injection on the site
  can read both.
- Only one tab per account runs the client; other tabs wait and take over when it closes.
- 1:1 only (no groups, attachments, read receipts or typing indicators).
- The login rate limiter is in memory and per process.
- The SDK is independently reviewed only by its authors' own process; it is not
  audited by a third party.
