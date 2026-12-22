({ context, event }) => {
  if (!event.atEnd) return { updates: [] };
  const hidden = (context.rows.entry ?? []).filter((r) => r.shown === "no").slice(0, 10);
  return {
    updates: hidden.map((r) => ({ op: "patch", entity: "entry", id: r.id, row: { shown: "yes" } })),
  };
}
