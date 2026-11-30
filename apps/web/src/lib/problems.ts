// Security and delivery problems the user has to know about and sometimes act
// on. They arrive from the crypto layer outside any button press, so they live
// in a small store the UI subscribes to.
export interface Problem {
  id: string;
  peer: string;
  kind: "identity-changed" | "decryption";
  message: string;
  // Set once the user has dealt with it; the banner then shows what to do next.
  resolved?: boolean;
}

const state = new Map<string, Problem[]>();
const listeners = new Map<string, Set<() => void>>();
const EMPTY: Problem[] = [];

const notify = (userId: string) => listeners.get(userId)?.forEach((listener) => listener());

export const getProblems = (userId: string): Problem[] => state.get(userId) ?? EMPTY;

export function reportProblem(userId: string, problem: Omit<Problem, "id">): void {
  const current = getProblems(userId);
  // One live banner per peer and kind; repeats would only stack up.
  const existing = current.find((p) => p.peer === problem.peer && p.kind === problem.kind && !p.resolved);
  if (existing) return;

  state.set(userId, [...current, { ...problem, id: `${problem.peer}:${problem.kind}:${Date.now()}` }]);
  notify(userId);
}

export function resolveProblem(userId: string, id: string): void {
  state.set(userId, getProblems(userId).map((p) => (p.id === id ? { ...p, resolved: true } : p)));
  notify(userId);
}

export function dismissProblem(userId: string, id: string): void {
  state.set(userId, getProblems(userId).filter((p) => p.id !== id));
  notify(userId);
}

export function subscribeProblems(userId: string, listener: () => void): () => void {
  let set = listeners.get(userId);
  if (!set) {
    set = new Set();
    listeners.set(userId, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}
