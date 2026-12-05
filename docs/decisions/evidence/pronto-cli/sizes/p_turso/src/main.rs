#[tokio::main(flavor = "current_thread")]
async fn main() -> turso::Result<()> {
    let db = turso::Builder::new_local(":memory:").experimental_materialized_views(true).build().await?;
    let c = db.connect()?;
    c.execute("CREATE TABLE sale (id INTEGER PRIMARY KEY, region TEXT, amount INTEGER)", ()).await?;
    c.execute("CREATE MATERIALIZED VIEW total AS SELECT region, SUM(amount) AS s, COUNT(*) AS n FROM sale GROUP BY region", ()).await?;
    c.execute("INSERT INTO sale (region, amount) VALUES ('n', 2), ('n', 3), ('s', 5)", ()).await?;
    c.execute("DELETE FROM sale WHERE amount = 3", ()).await?;
    let mut rows = c.query("SELECT region, s, n FROM total ORDER BY region", ()).await?;
    while let Some(r) = rows.next().await? { println!("{:?} {:?} {:?}", r.get_value(0)?, r.get_value(1)?, r.get_value(2)?); }
    Ok(())
}
