fn main() {
    let db = rusqlite::Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE sale (id INTEGER PRIMARY KEY, region TEXT, amount INTEGER); INSERT INTO sale (region, amount) VALUES ('n', 2), ('s', 5);").unwrap();
    let total: i64 = db.query_row("SELECT SUM(amount) FROM sale", [], |r| r.get(0)).unwrap();
    let rt = rquickjs::Runtime::new().unwrap();
    let cx = rquickjs::Context::full(&rt).unwrap();
    cx.with(|cx| { let v: i64 = cx.eval(format!("(t => t * 2)({total})")).unwrap(); println!("{v}"); });
}
