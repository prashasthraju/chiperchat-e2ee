import type { User } from "./user.js";

export interface AuthCredentials {
  username: string;
  password: string;
}

export interface AuthResponse {
  token: string;
  user: User;
}

// Result of looking a username up before starting a conversation.
export interface UserLookup {
  username: string;
  // True once the user has signed in on a device and published keys, i.e. they
  // can receive encrypted messages.
  ready: boolean;
}
