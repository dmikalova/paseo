interface Nestable {
  agentId: string;
  parentAgentId: string | null;
  lastUserAt: string;
}

/**
 * Puts each thread after its parent, with its depth. The thread or family that
 * the user wrote to last comes first. A child of a closed parent is a root.
 */
export function nest<T extends Nestable>(threads: T[]): { thread: T; depth: number }[] {
  const open = new Set(threads.map((thread) => thread.agentId));
  const parentOf = (thread: T) =>
    thread.parentAgentId && open.has(thread.parentAgentId) ? thread.parentAgentId : null;
  const walk = (parent: string | null, depth: number) =>
    threads
      .filter((thread) => parentOf(thread) === parent)
      .map((thread) => {
        const rows: { thread: T; depth: number }[] = [
          { thread, depth },
          ...walk(thread.agentId, depth + 1).flatMap((family) => family.rows),
        ];
        const last = Math.max(...rows.map((row) => Date.parse(row.thread.lastUserAt)));
        return { rows, last };
      })
      .sort((a, b) => b.last - a.last);
  return walk(null, 0).flatMap((family) => family.rows);
}
