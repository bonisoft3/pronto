// A fold that never moves `state`: it recomputes which hidden tiles an open
// blank tile touches and writes `want` where that answer changed. Each tile's
// own chart reads `want` and opens itself, so the cascade is the charts'.
({ context, event }) => {
  if (event.type === "refused") throw new Error(`store refused ${event.entity} (${event.kind})`);
  const tiles = context.rows.tile ?? [];
  const byId = new Map(tiles.map((t) => [t.id, t]));
  const wanted = new Set();
  for (const t of tiles) {
    if (t.state !== "open" || t.blank !== "yes") continue;
    const r = Number(t.id[1]);
    const c = Number(t.id[3]);
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        const n = byId.get(`r${r + dr}c${c + dc}`);
        if (n !== undefined && n.state === "hidden") wanted.add(n.id);
      }
    }
  }
  const updates = tiles
    .filter((t) => (t.want === "yes") !== wanted.has(t.id))
    .map((t) => ({ op: "patch", id: t.id, row: { want: wanted.has(t.id) ? "yes" : "no" } }));
  return { updates };
}
