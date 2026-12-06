// Read-only views of the offers and payments tables, for the Sales screen.
export function createSales(db) {
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  return {
    summary(limit = 200) {
      const offers = db.prepare(
        `SELECT o.id, i.creator, i.label, o.stars, o.style, o.status, o.created_at
           FROM offers o JOIN items i ON i.id = o.item_id ORDER BY o.id DESC LIMIT ?`,
      ).all(limit);
      const payments = db.prepare(
        `SELECT l.id, i.creator, i.label, l.stars, o.style, l.anomaly, l.created_at
           FROM ledger l LEFT JOIN offers o ON o.id = l.offer_id LEFT JOIN items i ON i.id = o.item_id
          ORDER BY l.id DESC LIMIT ?`,
      ).all(limit);
      const by_creator = db.prepare(
        `SELECT i.creator AS creator,
                COUNT(*) AS offers,
                SUM(CASE WHEN o.status IN ('paid','delivered') THEN 1 ELSE 0 END) AS paid,
                SUM(CASE WHEN o.status IN ('paid','delivered') THEN o.stars ELSE 0 END) AS stars
           FROM offers o JOIN items i ON i.id = o.item_id GROUP BY i.creator ORDER BY i.creator`,
      ).all();
      const totals = {
        offers: one('SELECT COUNT(*) AS n FROM offers').n,
        paid: one("SELECT COUNT(*) AS n FROM offers WHERE status IN ('paid','delivered')").n,
        delivered: one("SELECT COUNT(*) AS n FROM offers WHERE status='delivered'").n,
        payments: one('SELECT COUNT(*) AS n FROM ledger').n,
        stars: one('SELECT COALESCE(SUM(stars),0) AS n FROM ledger').n,
      };
      return { totals, by_creator, offers, payments };
    },
  };
}
