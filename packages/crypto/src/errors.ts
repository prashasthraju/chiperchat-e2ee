// Thrown for any non-2xx answer from the CipherChat server. `data` carries the
// server's structured detail; the SDK reads `data.code === "STALE_DEVICE"` to
// repair sessions with a reinstalled device.
export class RelayHttpError extends Error {
  override name = "RelayHttpError";

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly data?: unknown
  ) {
    super(message);
  }
}

export class UnsupportedRelayFeatureError extends Error {
  override name = "UnsupportedRelayFeatureError";

  constructor(feature: string) {
    super(`CipherChat relay does not support ${feature}`);
  }
}

// This browser already holds the keys of a different account.
export class LocalDeviceOwnedByOtherUserError extends Error {
  override name = "LocalDeviceOwnedByOtherUserError";

  constructor(readonly ownerUserId: string) {
    super(`This browser holds the encryption keys of "${ownerUserId}"`);
  }
}

// A contact's identity key on the server no longer matches the one this device
// pinned (they reinstalled, or someone is impersonating them). Sending and
// receiving are blocked until the user trusts the new identity.
export class ContactIdentityChangedError extends Error {
  override name = "ContactIdentityChangedError";

  constructor(readonly peer: string) {
    super(`${peer}'s security keys have changed`);
  }
}
