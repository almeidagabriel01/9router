// Account on/off switches. A save can fail (401, 500, network): callers must not show it as done.

// Saves isActive on each connection; returns the ones that were NOT saved.
export async function saveConnectionsActive(connections, isActive) {
  const saved = await Promise.all(connections.map(async (c) => {
    try {
      const res = await fetch(`/api/providers/${c.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive }),
      });
      return res.ok;
    } catch {
      return false;
    }
  }));
  return connections.filter((_, i) => !saved[i]);
}

// Puts the unsaved connections of `list` back to the state they had in `failed`.
export function revertActive(list, failed) {
  const before = new Map(failed.map((c) => [c.id, c.isActive]));
  return list.map((c) => (before.has(c.id) ? { ...c, isActive: before.get(c.id) } : c));
}

export const activeSaveError = (failed, total) =>
  `Could not save: ${failed} of ${total} account(s) kept the previous state.`;
