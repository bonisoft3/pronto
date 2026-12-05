#[tokio::main(flavor = "current_thread")]
async fn main() -> turso::Result<()> {
    let db = turso::Builder::new_local(":memory:").experimental_materialized_views(true).build().await?;
    let c = db.connect()?;
    c.execute("CREATE TABLE sale (id INTEGER PRIMARY KEY, region TEXT, amount INTEGER)", ()).await?;
    c.execute("CREATE MATERIALIZED VIEW total AS SELECT COUNT(*) AS n FROM sale", ()).await?;
    c.execute("INSERT INTO sale (region, amount) VALUES ('n', 2)", ()).await?;
    let mut rows = c.query("SELECT n FROM total", ()).await?;
    let n = match rows.next().await? { Some(r) => format!("{:?}", r.get_value(0)?), None => String::new() };
    let rt = rquickjs::Runtime::new().unwrap();
    let cx = rquickjs::Context::full(&rt).unwrap();
    cx.with(|cx| { let v: String = cx.eval(format!("JSON.stringify({{ n: {:?} }})", n)).unwrap(); println!("{v}"); });
    Ok(())
}
