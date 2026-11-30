// Defaults to the page's own origin: the dev server proxies /api and
// /socket.io to the backend, which also works from other devices on the LAN.
export const SERVER_URL: string =
  import.meta.env.VITE_SERVER_URL ?? window.location.origin;
