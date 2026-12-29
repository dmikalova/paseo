/** Puts each thread after its parent, with its depth. A child of a closed parent is a root. */
export function nest<T extends { agentId: string; parentAgentId: string | null }>(
  threads: T[],
): { thread: T; depth: number }[] {
  const open = new Set(threads.map((thread) => thread.agentId));
  const parentOf = (thread: T) =>
    thread.parentAgentId && open.has(thread.parentAgentId) ? thread.parentAgentId : null;
  const walk = (parent: string | null, depth: number): { thread: T; depth: number }[] =>
    threads
      .filter((thread) => parentOf(thread) === parent)
      .flatMap((thread) => [{ thread, depth }, ...walk(thread.agentId, depth + 1)]);
  return walk(null, 0);
}
